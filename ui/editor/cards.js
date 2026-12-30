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
  addFrontmatterProperty,
  hasFrontmatterSyntax,
  parseFrontmatterEntries,
  patchFrontmatterProperty,
  removeFrontmatterProperty,
} from "../frontmatter.js";
import { highlightCode, ensurePrismLoaded, isPrismReady } from "../highlight.js";
import {
  attachMathInputEnhancements,
  ensureKatexLoaded,
  getCachedMathHtml,
  isKatexReady,
  renderMathToHtml,
} from "../math.js";
import {
  ensureMermaidLoaded,
  isMermaidLanguage,
  renderMermaidToSvg,
} from "../mermaid.js";
import { isSvgImageSource } from "../app/image-viewer.js";

const EXPAND_ICON_SVG =
  '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9.5 2.5h4v4M13.5 2.5 9.2 6.8M6.5 13.5h-4v-4M2.5 13.5l4.3-4.3"/></svg>';
import {
  applySvgImageSizing,
  classifyImageSrc,
  CODE_LANGUAGES,
  detectCodeLanguage,
} from "./helpers.js";

function isReadOnlyEditKey(e) {
  const mod = e.ctrlKey || e.metaKey;
  const k = String(e.key || "").toLowerCase();
  if (mod && !e.altKey && (k === "v" || k === "x" || k === "z" || k === "y" || k === "b" || k === "i" || k === "d")) {
    return true;
  }
  if (!mod && !e.altKey) {
    if (e.key === "Backspace" || e.key === "Delete" || e.key === "Enter") {
      return true;
    }
    if (e.key && e.key.length === 1) return true;
  }
  return false;
}

/**
 * Specialized block card builders (code, math, frontmatter, raw, image) for BlockEditor.
 */
export const editorCardMethods = {
  createCodeCard(block, idx) {
    const isMermaid = isMermaidLanguage(block.language);
    const hasMermaidSource = Boolean((block.content || "").trim());

    if (isMermaid && (this.readOnly || !this.editingMermaidIds.has(block.id)) && hasMermaidSource) {
      const card = document.createElement("div");
      card.className = "block-mermaid-card";
      card.tabIndex = 0;

      const actions = document.createElement("div");
      actions.className = "mermaid-card-actions";

      const zoomBtn = document.createElement("button");
      zoomBtn.type = "button";
      zoomBtn.className = "math-card-btn mermaid-zoom-btn";
      zoomBtn.title = "View larger";
      zoomBtn.setAttribute("aria-label", "View larger");
      zoomBtn.hidden = true;
      zoomBtn.innerHTML = EXPAND_ICON_SVG;
      zoomBtn.addEventListener("mousedown", (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      zoomBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const svgEl = slot.querySelector("svg");
        if (!svgEl) return;
        this.onOpenImageViewer?.({
          kind: "mermaid",
          svgEl,
          title: "Mermaid diagram",
          triggerEl: zoomBtn,
        });
      });

      const copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.className = "math-card-btn mermaid-copy-btn";
      copyBtn.textContent = "Copy";
      copyBtn.title = "Copy Mermaid diagram source";
      copyBtn.addEventListener("mousedown", (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      copyBtn.addEventListener("click", async (e) => {
        e.stopPropagation();
        const b = this.blocks.find((x) => x.id === block.id);
        try {
          await navigator.clipboard.writeText(b ? b.content || "" : "");
          copyBtn.textContent = "Copied!";
          this.onToast?.("Copied Mermaid");
          setTimeout(() => {
            if (copyBtn.isConnected) copyBtn.textContent = "Copy";
          }, 1200);
        } catch {
          // Ignore clipboard failure
        }
      });

      const editBtn = document.createElement("button");
      editBtn.type = "button";
      editBtn.className = "math-card-btn mermaid-edit-btn";
      editBtn.title = "Edit Mermaid diagram";
      editBtn.setAttribute("aria-label", "Edit Mermaid diagram");
      editBtn.innerHTML =
        '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11.5 2.5a1.4 1.4 0 0 1 2 2L5 13l-3 .75L2.75 11z"/></svg><span>Edit</span>';
      editBtn.addEventListener("mousedown", (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      editBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        if (this._guardReadOnly?.()) return;
        this.editingMermaidIds.add(block.id);
        this.render(block.id, "end");
      });

      actions.appendChild(zoomBtn);
      actions.appendChild(copyBtn);
      actions.appendChild(editBtn);
      card.appendChild(actions);

      const display = document.createElement("div");
      display.className = "mermaid-card-display";
      display.dataset.mermaid = block.content || "";
      const slot = document.createElement("div");
      slot.className = "sw-mermaid-render";
      const fallbackPre = document.createElement("pre");
      fallbackPre.className = "code-highlight";
      const fallbackCode = document.createElement("code");
      fallbackCode.innerHTML = highlightCode(block.content || "", block.language || "mermaid");
      fallbackPre.appendChild(fallbackCode);
      slot.appendChild(fallbackPre);
      display.appendChild(slot);

      display.addEventListener("dblclick", () => {
        if (this._guardReadOnly?.()) return;
        this.editingMermaidIds.add(block.id);
        this.render(block.id, "end");
      });
      display.addEventListener("click", (e) => {
        if (e.target.closest(".sw-mermaid-error")) {
          if (this._guardReadOnly?.()) return;
          this.editingMermaidIds.add(block.id);
          this.render(block.id, "end");
        }
      });
      card.appendChild(display);

      card.addEventListener("keydown", (e) => {
        const curIdx = this.blocks.findIndex((b) => b.id === block.id);
        if (curIdx === -1) return;
        if (e.key === "Enter" && !e.shiftKey) {
          e.preventDefault();
          if (this._guardReadOnly?.()) return;
          this.editingMermaidIds.add(block.id);
          this.render(block.id, "end");
        } else if (e.key === "Backspace" || e.key === "Delete") {
          e.preventDefault();
          if (this._guardReadOnly?.()) return;
          this.deleteBlock(curIdx);
        } else if (e.key === "ArrowUp") {
          const prev = this.findPreviousVisibleBlock(curIdx);
          if (prev) {
            e.preventDefault();
            this.focusBlock(prev.id, "end");
          }
        } else if (e.key === "ArrowDown") {
          const next = this.findNextVisibleBlock(curIdx);
          if (next) {
            e.preventDefault();
            this.focusBlock(next.id, "start");
          }
        }
      });

      return card;
    }

    const card = document.createElement("div");
    card.className = isMermaid ? "block-code-card is-mermaid-editing" : "block-code-card";

    const header = document.createElement("div");
    header.className = "code-header";

    const select = document.createElement("select");
    select.className = "code-lang-select";
    select.disabled = Boolean(this.readOnly);
    const currentLang = (block.language || "text").trim() || "text";
    const langs = CODE_LANGUAGES.includes(currentLang)
      ? CODE_LANGUAGES
      : [currentLang, ...CODE_LANGUAGES];
    for (const lang of langs) {
      const opt = document.createElement("option");
      opt.value = lang;
      opt.textContent = lang;
      if (lang === currentLang) opt.selected = true;
      select.appendChild(opt);
    }
    select.addEventListener("change", () => {
      if (this._guardReadOnly?.()) {
        select.value = currentLang;
        return;
      }
      const b = this.blocks[this.indexOfBlockId(block.id)];
      if (!b) return;
      const wasMermaid = isMermaidLanguage(b.language);
      const nextIsMermaid = isMermaidLanguage(select.value);
      this.autoDetectedCodeIds.add(block.id);
      this.withBlockUndo(block.id, () => {
        b.language = select.value === "text" ? "" : select.value;
      });
      this.onDirty();
      if (wasMermaid !== nextIsMermaid) {
        if (nextIsMermaid) {
          this.editingMermaidIds.add(block.id);
          this.render(block.id, "end");
        } else {
          this.editingMermaidIds.delete(block.id);
          this.render(block.id, "end");
        }
        return;
      }
      syncHighlight();
    });

    const headerActions = document.createElement("div");
    headerActions.className = "code-header-actions";

    const copyBtn = document.createElement("button");
    copyBtn.className = "code-copy-btn";
    copyBtn.textContent = "Copy";
    copyBtn.addEventListener("click", async () => {
      const b = this.blocks.find((x) => x.id === block.id);
      try {
        await navigator.clipboard.writeText(b ? b.content : "");
        copyBtn.textContent = "Copied!";
        setTimeout(() => {
          copyBtn.textContent = "Copy";
        }, 1200);
      } catch {
        copyBtn.textContent = "Copy";
      }
    });

    header.appendChild(select);
    headerActions.appendChild(copyBtn);
    if (isMermaid) {
      const doneBtn = document.createElement("button");
      doneBtn.type = "button";
      doneBtn.className = "code-copy-btn mermaid-done-btn";
      doneBtn.textContent = "Done";
      doneBtn.title = "Render diagram (Ctrl+Enter / Esc)";
      doneBtn.addEventListener("mousedown", (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      doneBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        if (!ta.value.trim()) return;
        this.editingMermaidIds.delete(block.id);
        this.render(block.id);
      });
      headerActions.appendChild(doneBtn);
    }
    header.appendChild(headerActions);
    card.appendChild(header);

    const wrap = document.createElement("div");
    wrap.className = "code-editor-wrap";

    const pre = document.createElement("pre");
    pre.className = "code-highlight";
    pre.setAttribute("aria-hidden", "true");
    const codeEl = document.createElement("code");
    pre.appendChild(codeEl);

    const ta = document.createElement("textarea");
    ta.className = "code-textarea";
    ta.readOnly = Boolean(this.readOnly);
    ta.spellcheck = false;
    ta.placeholder = isMermaid
      ? "graph TD\n  A[Start] --> B[End]"
      : "Write code...";
    ta.value = block.content || "";

    const syncHighlight = () => {
      const lang = select.value === "text" ? "" : select.value;
      const raw = ta.value;
      const html = highlightCode(raw, lang);
      codeEl.innerHTML = raw.endsWith("\n") ? `${html} ` : (html || " ");
      if (raw && lang && lang !== "text" && lang !== "mermaid" && !isPrismReady()) {
        ensurePrismLoaded()
          .then(() => {
            if (codeEl.isConnected) {
              const updatedLang = select.value === "text" ? "" : select.value;
              const updatedRaw = ta.value;
              const updatedHtml = highlightCode(updatedRaw, updatedLang);
              codeEl.innerHTML = updatedRaw.endsWith("\n") ? `${updatedHtml} ` : (updatedHtml || " ");
            }
          })
          .catch(() => {});
      }
    };
    syncHighlight();

    let previewEl = null;
    let previewTimer = null;
    let previewSeq = 0;
    const renderLiveMermaidPreview = async (rawVal) => {
      if (!previewEl || !previewEl.isConnected) return;
      const seq = ++previewSeq;
      const trimmed = String(rawVal || "").trim();
      if (!trimmed) {
        previewEl.innerHTML = '<span class="mermaid-live-empty">Live Mermaid preview</span>';
        return;
      }
      try {
        await ensureMermaidLoaded();
      } catch {
        return;
      }
      if (!previewEl.isConnected || seq !== previewSeq) return;
      const res = await renderMermaidToSvg(trimmed);
      if (!previewEl.isConnected || seq !== previewSeq) return;
      if (res.ok) {
        previewEl.innerHTML = `<div class="sw-mermaid-render">${res.svg}</div>`;
      } else {
        const msg = document.createElement("div");
        msg.className = "sw-mermaid-error";
        msg.textContent = res.error || "Invalid Mermaid syntax";
        previewEl.innerHTML = "";
        previewEl.appendChild(msg);
      }
    };
    const scheduleLiveMermaidPreview = (val) => {
      if (!isMermaid) return;
      if (previewTimer) clearTimeout(previewTimer);
      previewTimer = setTimeout(() => {
        previewTimer = null;
        renderLiveMermaidPreview(val);
      }, 220);
    };

    let typedSinceSnap = false;
    let detectTimer = null;
    const tryDetectOnce = () => {
      if (detectTimer) {
        clearTimeout(detectTimer);
        detectTimer = null;
      }
      if (!ta.isConnected || this.autoDetectedCodeIds.has(block.id)) return;
      const b = this.blocks.find((x) => x.id === block.id);
      if (!b || (b.language && b.language !== "text")) {
        this.autoDetectedCodeIds.add(block.id);
        return;
      }
      if (ta.value.trim().length < 6) return;
      const detected = detectCodeLanguage(ta.value);
      if (detected) {
        b.language = detected;
        select.value = detected;
        this.autoDetectedCodeIds.add(block.id);
        this.onDirty();
        if (isMermaidLanguage(detected)) {
          this.editingMermaidIds.add(block.id);
          const pos = ta.selectionStart;
          this.render(block.id, { offset: pos });
          return;
        }
        syncHighlight();
      }
    };

    ta.addEventListener("paste", (e) => {
      if (this.readOnly) {
        e.preventDefault();
        this._guardReadOnly?.();
      }
    });
    ta.addEventListener("cut", (e) => {
      if (this.readOnly) {
        e.preventDefault();
        this._guardReadOnly?.();
      }
    });
    ta.addEventListener("input", (e) => {
      if (this.readOnly) {
        e.preventDefault?.();
        ta.value = block.content || "";
        this._guardReadOnly?.();
        return;
      }
      const b = this.blocks[this.indexOfBlockId(block.id)];
      if (b) {
        const prev = b.content ?? "";
        b.content = ta.value;
        this.recordTextUndo(block.id, "content", prev, ta.value, { coalesce: e?.inputType !== "insertFromPaste" });
      }
      syncHighlight();
      if (isMermaid) {
        scheduleLiveMermaidPreview(ta.value);
      }
      this.onDirty();

      if (!this.autoDetectedCodeIds.has(block.id) && (!b?.language || b.language === "text")) {
        if (e.inputType === "insertFromPaste" || ta.value.includes("\n")) {
          tryDetectOnce();
        } else {
          if (detectTimer) clearTimeout(detectTimer);
          detectTimer = setTimeout(tryDetectOnce, 220);
        }
      }
    });

    ta.addEventListener("blur", () => {
      this.resetTypingUndoGroup();
      tryDetectOnce();
      if (isMermaid) {
        setTimeout(() => {
          if (!ta.isConnected || this.isRendering) return;
          if (card.contains(document.activeElement)) return;
          if (!ta.value.trim()) return;
          this.editingMermaidIds.delete(block.id);
          this.render();
        }, 60);
      }
    });

    ta.addEventListener("keydown", (e) => {
      if (this.readOnly && isReadOnlyEditKey(e)) {
        e.preventDefault();
        this._guardReadOnly?.();
        return;
      }
      if (e.key === "Tab") {
        if (this.readOnly) return;
        e.preventDefault();
        const start = ta.selectionStart;
        const end = ta.selectionEnd;
        ta.value = ta.value.slice(0, start) + "  " + ta.value.slice(end);
        ta.setSelectionRange(start + 2, start + 2);
        const b = this.blocks.find((x) => x.id === block.id);
        if (b) b.content = ta.value;
        syncHighlight();
        if (isMermaid) scheduleLiveMermaidPreview(ta.value);
        this.onDirty();
        return;
      }

      if (isMermaid && (((e.ctrlKey || e.metaKey) && e.key === "Enter") || (e.key === "Escape" && !e.defaultPrevented))) {
        if (ta.value.trim()) {
          e.preventDefault();
          this.editingMermaidIds.delete(block.id);
          this.render(block.id);
          return;
        }
      }

      if ((e.ctrlKey || e.shiftKey) && e.key === "Enter") {
        e.preventDefault();
        const curIdx = this.blocks.findIndex((x) => x.id === block.id);
        if (curIdx !== -1) this.insertParagraphAfter(curIdx);
        return;
      }

      if (e.key === "Backspace" && ta.value === "" && ta.selectionStart === 0) {
        e.preventDefault();
        const curIdx = this.indexOfBlockId(block.id);
        if (curIdx !== -1) {
          this.withBlockUndo(block.id, () => {
            this.editingMermaidIds.delete(block.id);
            this.blocks[curIdx] = { id: block.id, type: "paragraph", content: "" };
          });
          this.render(block.id, "start");
          this.onDirty();
        }
        return;
      }

      if (e.key === "ArrowUp" && ta.selectionStart === 0 && ta.selectionEnd === 0) {
        const curIdx = this.blocks.findIndex((x) => x.id === block.id);
        const prev = this.findPreviousVisibleBlock(curIdx);
        if (prev) {
          e.preventDefault();
          this.focusBlock(prev.id, "end");
        }
        return;
      }

      if (
        e.key === "ArrowDown" &&
        ta.selectionStart === ta.value.length &&
        ta.selectionEnd === ta.value.length
      ) {
        const curIdx = this.blocks.findIndex((x) => x.id === block.id);
        const next = this.findNextVisibleBlock(curIdx);
        if (next) {
          e.preventDefault();
          this.focusBlock(next.id, "start");
        }
      }
    });

    wrap.appendChild(pre);
    wrap.appendChild(ta);
    card.appendChild(wrap);
    if (isMermaid) {
      previewEl = document.createElement("div");
      previewEl.className = "mermaid-live-preview";
      card.appendChild(previewEl);
      renderLiveMermaidPreview(ta.value);
    }
    return card;
  },

  createMathCard(block, idx) {
    const cardDocGen = this.docGen;
    const isEditing = !this.readOnly && this.editingMathIds.has(block.id);
    const card = document.createElement("div");
    card.className = isEditing ? "block-math-card is-editing" : "block-math-card";
    card.tabIndex = isEditing ? -1 : 0;

    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "math-card-btn math-copy-btn";
    copyBtn.textContent = "Copy LaTeX";
    copyBtn.title = "Copy raw LaTeX source";
    copyBtn.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    copyBtn.addEventListener("click", async (e) => {
      e.stopPropagation();
      const b = this.blocks.find((x) => x.id === block.id);
      const latex = b ? b.content || "" : "";
      try {
        await navigator.clipboard.writeText(latex);
        copyBtn.textContent = "Copied!";
        this.onToast?.("Copied LaTeX");
        setTimeout(() => {
          if (copyBtn.isConnected) copyBtn.textContent = "Copy LaTeX";
        }, 1200);
      } catch {
        // Ignore clipboard failure
      }
    });

    if (!isEditing) {
      const actions = document.createElement("div");
      actions.className = "math-card-actions";

      const editBtn = document.createElement("button");
      editBtn.type = "button";
      editBtn.className = "math-card-btn";
      editBtn.textContent = "Edit";
      editBtn.addEventListener("mousedown", (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      editBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        if (this._guardReadOnly?.()) return;
        this.editingMathIds.add(block.id);
        this.updateMathCard(block.id, { focusBlockId: block.id, caretMode: "end" });
      });

      actions.appendChild(copyBtn);
      actions.appendChild(editBtn);
      card.appendChild(actions);

      const display = document.createElement("div");
      display.className = "math-card-display";
      const rawLatex = (block.content || "").trim();
      if (rawLatex) {
        display.dataset.latex = block.content || "";
        display.dataset.display = "1";
        const slot = document.createElement("div");
        slot.className = "sw-math-render";
        const cachedHtml = isKatexReady()
          ? getCachedMathHtml(block.content || "", true)
          : null;
        if (cachedHtml !== null) {
          slot.innerHTML = cachedHtml;
          display.dataset.mathRendered = "1";
          display.classList.add("is-katex-ready");
        } else if (isKatexReady() && !this._virt) {
          slot.innerHTML = renderMathToHtml(block.content || "", true);
          display.dataset.mathRendered = "1";
          display.classList.add("is-katex-ready");
        } else {
          slot.textContent = block.content || "";
        }
        display.appendChild(slot);
      } else {
        const ph = document.createElement("div");
        ph.className = "math-card-placeholder";
        ph.textContent = "Add LaTeX equation...";
        display.appendChild(ph);
      }
      display.addEventListener("click", () => {
        if (this._guardReadOnly?.()) return;
        this.editingMathIds.add(block.id);
        this.updateMathCard(block.id, { focusBlockId: block.id, caretMode: "end" });
      });
      card.appendChild(display);

      card.addEventListener("keydown", (e) => {
        const curIdx = this.blocks.findIndex((b) => b.id === block.id);
        if (curIdx === -1) return;
        if (e.key === "Enter" && !e.shiftKey) {
          e.preventDefault();
          if (this._guardReadOnly?.()) return;
          this.editingMathIds.add(block.id);
          this.updateMathCard(block.id, { focusBlockId: block.id, caretMode: "end" });
        } else if (e.key === "Backspace" || e.key === "Delete") {
          e.preventDefault();
          if (this._guardReadOnly?.()) return;
          this.deleteBlock(curIdx);
        } else if (e.key === "ArrowUp") {
          const prev = this.findPreviousVisibleBlock(curIdx);
          if (prev) {
            e.preventDefault();
            this.focusBlock(prev.id, "end");
          }
        } else if (e.key === "ArrowDown") {
          const next = this.findNextVisibleBlock(curIdx);
          if (next) {
            e.preventDefault();
            this.focusBlock(next.id, "start");
          }
        }
      });

      return card;
    }

    const header = document.createElement("div");
    header.className = "math-edit-header";
    const badge = document.createElement("span");
    badge.className = "math-edit-badge";
    badge.textContent = "LaTeX Math";

    const headerActions = document.createElement("div");
    headerActions.className = "math-edit-header-actions";
    const doneBtn = document.createElement("button");
    doneBtn.type = "button";
    doneBtn.className = "math-card-btn math-done-btn";
    doneBtn.textContent = "Done";
    doneBtn.title = "Finish editing (Ctrl+Enter / Esc)";
    doneBtn.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    doneBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.editingMathIds.delete(block.id);
      this.updateMathCard(block.id, { focusBlockId: block.id });
    });
    headerActions.appendChild(copyBtn);
    headerActions.appendChild(doneBtn);
    header.appendChild(badge);
    header.appendChild(headerActions);
    card.appendChild(header);

    const ta = document.createElement("textarea");
    ta.className = "math-textarea";
    ta.spellcheck = false;
    ta.placeholder = "\\int_0^1 x^2 \\, dx = \\frac{1}{3}";
    ta.value = block.content || "";

    const preview = document.createElement("div");
    preview.className = "math-live-preview";

    const updatePreview = (val) => {
      const trimmed = String(val || "").trim();
      if (!trimmed) {
        preview.innerHTML = '<span class="math-live-empty">Live KaTeX preview</span>';
        return;
      }
      if (window.katex?.renderToString) {
        preview.innerHTML = renderMathToHtml(val, true);
      } else {
        preview.textContent = val;
        ensureKatexLoaded()
          .then(() => {
            if (preview.isConnected) {
              preview.innerHTML = renderMathToHtml(ta.value, true);
            }
          })
          .catch(() => {});
      }
    };

    const autoResize = () => {
      ta.style.height = "auto";
      ta.style.height = `${Math.max(44, ta.scrollHeight)}px`;
    };
    requestAnimationFrame(autoResize);
    updatePreview(ta.value);

    const handleValChange = (val) => {
      const b = this.blocks[this.indexOfBlockId(block.id)];
      if (b) {
        if (b.inline_delim !== undefined && val.includes("\n")) {
          this.withBlockUndo(block.id, () => {
            b.content = val;
            delete b.inline_delim;
          });
        } else {
          const prev = b.content ?? "";
          b.content = val;
          this.recordTextUndo(block.id, "content", prev, val, { coalesce: true });
        }
      }
      autoResize();
      updatePreview(val);
      this.onDirty();
    };

    attachMathInputEnhancements(ta, { onValueChange: handleValChange });

    ta.addEventListener("blur", () => {
      this.resetTypingUndoGroup();
      setTimeout(() => {
        if (
          !ta.isConnected ||
          this.isRendering ||
          this.docGen !== cardDocGen ||
          !this.editingMathIds.has(block.id)
        ) {
          return;
        }
        const active = document.activeElement;
        if (card.contains(active) || active?.closest?.(".math-ac-popover")) return;
        this.editingMathIds.delete(block.id);
        this.updateMathCard(block.id);
      }, 60);
    });

    ta.addEventListener("keydown", (e) => {
      if (((e.ctrlKey || e.metaKey) && e.key === "Enter") || (e.key === "Escape" && !e.defaultPrevented)) {
        e.preventDefault();
        e.stopPropagation();
        this.editingMathIds.delete(block.id);
        if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
          const curIdx = this.blocks.findIndex((x) => x.id === block.id);
          if (curIdx !== -1 && e.shiftKey) {
            this.insertParagraphAfter(curIdx);
            return;
          }
        }
        this.updateMathCard(block.id, { focusBlockId: block.id });
        return;
      }
      if (e.key === "ArrowUp" && ta.selectionStart === 0 && ta.selectionEnd === 0) {
        const curIdx = this.blocks.findIndex((x) => x.id === block.id);
        const prev = this.findPreviousVisibleBlock(curIdx);
        if (prev) {
          e.preventDefault();
          this.editingMathIds.delete(block.id);
          this.updateMathCard(block.id, { focusBlockId: prev.id, caretMode: "end" });
        }
        return;
      }
      if (
        e.key === "ArrowDown" &&
        ta.selectionStart === ta.value.length &&
        ta.selectionEnd === ta.value.length
      ) {
        const curIdx = this.blocks.findIndex((x) => x.id === block.id);
        const next = this.findNextVisibleBlock(curIdx);
        if (next) {
          e.preventDefault();
          this.editingMathIds.delete(block.id);
          this.updateMathCard(block.id, { focusBlockId: next.id, caretMode: "start" });
        }
      }
    });

    card.appendChild(ta);
    card.appendChild(preview);
    return card;
  },

  createFrontmatterTypeIcon(type) {
    const svgWrap =
      '<svg class="fm-type-icon" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">';
    if (type === "number") {
      return `${svgWrap}<path d="M5.8 2.8L4.4 13.2M11.6 2.8l-1.4 10.4M2.8 6h10.8M2.4 10h10.8"/></svg>`;
    }
    if (type === "boolean") {
      return `${svgWrap}<rect x="2.5" y="2.5" width="11" height="11" rx="2"/><path d="M5.2 8.2l1.9 1.9 3.7-3.9"/></svg>`;
    }
    if (type === "date") {
      return `${svgWrap}<rect x="2.2" y="3.2" width="11.6" height="10.4" rx="1.6"/><path d="M5 1.8v2.6M11 1.8v2.6M2.2 6.5h11.6"/></svg>`;
    }
    if (type === "list") {
      return `${svgWrap}<circle cx="3.2" cy="4.5" r="0.9" fill="currentColor" stroke="none"/><circle cx="3.2" cy="8" r="0.9" fill="currentColor" stroke="none"/><circle cx="3.2" cy="11.5" r="0.9" fill="currentColor" stroke="none"/><path d="M6 4.5h7.5M6 8h7.5M6 11.5h7.5"/></svg>`;
    }
    if (type === "complex") {
      return `${svgWrap}<path d="M5.8 3.2C4.6 3.2 4.2 3.8 4.2 4.8v1.9c0 .7-.4 1.1-1 1.3.6.2 1 .6 1 1.3v1.9c0 1 .4 1.6 1.6 1.6M10.2 3.2c1.2 0 1.6.6 1.6 1.6v1.9c0 .7.4 1.1 1 1.3-.6.2-1 .6-1 1.3v1.9c0 1-.4 1.6-1.6 1.6"/></svg>`;
    }
    return `${svgWrap}<path d="M3.2 4h9.6M8 4v8.8M5.8 12.8h4.4"/></svg>`;
  },

  createFrontmatterCard(block) {
    const isCollapsed = this.collapsedFrontmatterIds.has(block.id);
    const isRaw = !this.readOnly && this.rawFrontmatterIds.has(block.id);
    const rawStr = String(block.raw || "");
    const entries = parseFrontmatterEntries(rawStr);

    const card = document.createElement("div");
    card.className = "block-frontmatter-card";
    if (isCollapsed) card.classList.add("is-collapsed");
    if (isRaw) card.classList.add("is-raw");

    const header = document.createElement("div");
    header.className = "fm-header";

    const togglePill = document.createElement("button");
    togglePill.type = "button";
    togglePill.className = "fm-toggle-pill";
    togglePill.setAttribute("aria-expanded", isCollapsed ? "false" : "true");
    togglePill.innerHTML =
      '<svg class="fm-chevron" viewBox="0 0 12 12" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 4.2L6 7.7L9.5 4.2"/></svg>' +
      '<span class="fm-title">Properties</span>' +
      `<span class="fm-count">${entries.length}</span>`;
    togglePill.addEventListener("click", () => {
      if (this.collapsedFrontmatterIds.has(block.id)) {
        this.collapsedFrontmatterIds.delete(block.id);
      } else {
        this.collapsedFrontmatterIds.add(block.id);
      }
      this.render();
    });

    const modeBtn = document.createElement("button");
    modeBtn.type = "button";
    modeBtn.className = "fm-mode-btn";
    modeBtn.title = isRaw ? "Switch to Properties view" : "Edit raw YAML frontmatter";
    modeBtn.innerHTML =
      '<svg class="fm-mode-icon" viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5.2 4.5L1.8 8l3.4 3.5M10.8 4.5L14.2 8l-3.4 3.5"/></svg>' +
      `<span>${isRaw ? "Properties" : "YAML"}</span>`;
    modeBtn.addEventListener("click", () => {
      if (this._guardReadOnly?.()) return;
      const b = this.blocks.find((x) => x.id === block.id);
      const latestRaw = String(b ? b.raw : block.raw || "");
      if (this.rawFrontmatterIds.has(block.id)) {
        if (!hasFrontmatterSyntax(latestRaw)) {
          this.onToast?.("Frontmatter needs opening --- and closing --- or ... to switch back.", true);
          return;
        }
        this.rawFrontmatterIds.delete(block.id);
      } else {
        this.rawFrontmatterIds.add(block.id);
        this.collapsedFrontmatterIds.delete(block.id);
      }
      this.render(block.id, "start");
    });

    header.appendChild(togglePill);
    header.appendChild(modeBtn);
    card.appendChild(header);

    if (isCollapsed) {
      return card;
    }

    if (isRaw) {
      const rawWrap = document.createElement("div");
      rawWrap.className = "fm-raw-wrap";

      const ta = document.createElement("textarea");
      ta.className = "fm-raw-textarea";
      ta.spellcheck = false;
      ta.value = rawStr;
      const autoResize = () => {
        ta.style.height = "auto";
        ta.style.height = `${Math.max(44, ta.scrollHeight)}px`;
      };
      requestAnimationFrame(autoResize);

      ta.addEventListener("input", () => {
        const b = this.blocks[this.indexOfBlockId(block.id)];
        if (b) {
          const prev = b.raw ?? "";
          b.raw = ta.value;
          this.recordTextUndo(block.id, "raw", prev, ta.value, { coalesce: true });
        }
        autoResize();
        this.onDirty();
      });

      ta.addEventListener("blur", () => {
        this.resetTypingUndoGroup();
      });

      ta.addEventListener("keydown", (e) => {
        if (e.key === "Escape") {
          if (hasFrontmatterSyntax(ta.value)) {
            e.preventDefault();
            this.rawFrontmatterIds.delete(block.id);
            this.render(block.id, "start");
          }
          return;
        }
        if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
          e.preventDefault();
          const curIdx = this.blocks.findIndex((x) => x.id === block.id);
          if (curIdx !== -1) this.insertParagraphAfter(curIdx);
          return;
        }
        if (e.key === "ArrowUp" && ta.selectionStart === 0 && ta.selectionEnd === 0) {
          const curIdx = this.blocks.findIndex((x) => x.id === block.id);
          const prev = this.findPreviousVisibleBlock(curIdx);
          if (prev) {
            e.preventDefault();
            this.focusBlock(prev.id, "end");
          }
          return;
        }
        if (
          e.key === "ArrowDown" &&
          ta.selectionStart === ta.value.length &&
          ta.selectionEnd === ta.value.length
        ) {
          const curIdx = this.blocks.findIndex((x) => x.id === block.id);
          const next = this.findNextVisibleBlock(curIdx);
          if (next) {
            e.preventDefault();
            this.focusBlock(next.id, "start");
          }
        }
      });

      rawWrap.appendChild(ta);
      card.appendChild(rawWrap);
      return card;
    }

    const rowsEl = document.createElement("div");
    rowsEl.className = "fm-rows";

    const commitPatch = (entryIdx, nextKey, nextVal, nextType, focusSelector = null) => {
      if (this._guardReadOnly?.()) return;
      const b = this.blocks[this.indexOfBlockId(block.id)];
      if (!b) return;
      const patched = patchFrontmatterProperty(b.raw || "", entryIdx, nextKey, nextVal, nextType);
      if (patched === (b.raw || "")) return;
      this.withBlockUndo(block.id, () => {
        b.raw = patched;
      });
      this.onDirty();
      this.render();
      if (focusSelector) {
        const nextRow = this.containerEl.querySelector(
          `.block-row[data-id="${CSS.escape(block.id)}"]`
        );
        const focusTarget = nextRow?.querySelector(focusSelector);
        if (focusTarget) {
          focusTarget.focus();
        }
      }
    };

    entries.forEach((entry, entryIdx) => {
      const fmRow = document.createElement("div");
      fmRow.className = "fm-row";
      fmRow.dataset.entryIdx = String(entryIdx);

      const keyCell = document.createElement("div");
      keyCell.className = "fm-key-cell";
      keyCell.innerHTML = this.createFrontmatterTypeIcon(entry.type);

      const keyInput = document.createElement("input");
      keyInput.type = "text";
      keyInput.className = "fm-key-input";
      keyInput.value = entry.key;
      keyInput.spellcheck = false;
      keyInput.setAttribute("aria-label", "Property name");
      if (this.readOnly) {
        keyInput.readOnly = true;
        keyInput.addEventListener("paste", (e) => {
          e.preventDefault();
          this._guardReadOnly?.();
        });
        keyInput.addEventListener("cut", (e) => {
          e.preventDefault();
          this._guardReadOnly?.();
        });
        keyInput.addEventListener("keydown", (e) => {
          if (isReadOnlyEditKey(e)) {
            e.preventDefault();
            this._guardReadOnly?.();
          }
        });
      } else if (entry.complex) {
        keyInput.readOnly = true;
        keyInput.title = "Nested YAML key (edit in YAML view)";
      } else {
        const commitKey = (focusVal = false) => {
          const trimmed = keyInput.value.trim();
          if (!trimmed) {
            keyInput.value = entry.key;
            return;
          }
          if (trimmed === entry.key) {
            if (focusVal) {
              const target = fmRow.querySelector(".fm-value-input, .fm-bool-check, .fm-chip-add-input");
              target?.focus();
            }
            return;
          }
          const nextVal = entry.type === "list" ? entry.items : entry.value;
          commitPatch(
            entryIdx,
            trimmed,
            nextVal,
            entry.type,
            focusVal
              ? `.fm-row[data-entry-idx="${entryIdx}"] .fm-value-input, .fm-row[data-entry-idx="${entryIdx}"] .fm-bool-check, .fm-row[data-entry-idx="${entryIdx}"] .fm-chip-add-input`
              : null
          );
        };
        keyInput.addEventListener("blur", () => commitKey(false));
        keyInput.addEventListener("keydown", (e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            commitKey(true);
          } else if (e.key === "Escape") {
            e.preventDefault();
            keyInput.value = entry.key;
            keyInput.blur();
          }
        });
      }
      keyCell.appendChild(keyInput);

      const valCell = document.createElement("div");
      valCell.className = "fm-val-cell";

      if (entry.complex) {
        const complexBtn = document.createElement("button");
        complexBtn.type = "button";
        complexBtn.className = "fm-complex-pill";
        complexBtn.textContent = "Nested YAML - Edit in <> YAML";
        complexBtn.addEventListener("click", () => {
          if (this._guardReadOnly?.()) return;
          this.rawFrontmatterIds.add(block.id);
          this.collapsedFrontmatterIds.delete(block.id);
          this.render(block.id, "start");
        });
        valCell.appendChild(complexBtn);
      } else if (entry.type === "boolean") {
        const boolWrap = document.createElement("label");
        boolWrap.className = "fm-bool-wrap";
        const chk = document.createElement("input");
        chk.type = "checkbox";
        chk.className = "fm-bool-check";
        chk.checked = Boolean(entry.value);
        chk.setAttribute("aria-label", entry.key);
        const stateLbl = document.createElement("span");
        stateLbl.className = "fm-bool-label";
        stateLbl.textContent = chk.checked ? "true" : "false";
        chk.addEventListener("click", (e) => {
          if (this.readOnly) {
            e.preventDefault();
            this._guardReadOnly?.();
          }
        });
        chk.addEventListener("change", () => {
          if (this._guardReadOnly?.()) {
            chk.checked = Boolean(entry.value);
            return;
          }
          commitPatch(
            entryIdx,
            entry.key,
            chk.checked,
            "boolean",
            `.fm-row[data-entry-idx="${entryIdx}"] .fm-bool-check`
          );
        });
        boolWrap.appendChild(chk);
        boolWrap.appendChild(stateLbl);
        valCell.appendChild(boolWrap);
      } else if (entry.type === "list") {
        const chipsWrap = document.createElement("div");
        chipsWrap.className = "fm-chips";

        entry.items.forEach((item, itemIdx) => {
          const chip = document.createElement("span");
          chip.className = "fm-chip";
          const chipText = document.createElement("span");
          chipText.className = "fm-chip-text";
          chipText.textContent = item;
          const chipRemove = document.createElement("button");
          chipRemove.type = "button";
          chipRemove.className = "fm-chip-remove";
          chipRemove.setAttribute("aria-label", `Remove ${item}`);
          chipRemove.textContent = "×";
          chipRemove.addEventListener("click", () => {
            if (this._guardReadOnly?.()) return;
            const nextItems = entry.items.filter((_, k) => k !== itemIdx);
            commitPatch(
              entryIdx,
              entry.key,
              nextItems,
              "list",
              `.fm-row[data-entry-idx="${entryIdx}"] .fm-chip-add-input`
            );
          });
          chip.appendChild(chipText);
          chip.appendChild(chipRemove);
          chipsWrap.appendChild(chip);
        });

        const addChipInput = document.createElement("input");
        addChipInput.type = "text";
        addChipInput.className = "fm-chip-add-input";
        addChipInput.placeholder = "+ Add";
        addChipInput.spellcheck = false;
        addChipInput.setAttribute("aria-label", `Add item to ${entry.key}`);
        addChipInput.readOnly = Boolean(this.readOnly);
        const commitAddChip = () => {
          if (this._guardReadOnly?.()) return;
          const v = addChipInput.value.trim();
          if (!v) return;
          addChipInput.value = "";
          commitPatch(
            entryIdx,
            entry.key,
            [...entry.items, v],
            "list",
            `.fm-row[data-entry-idx="${entryIdx}"] .fm-chip-add-input`
          );
        };
        addChipInput.addEventListener("keydown", (e) => {
          if (e.key === "Enter" || e.key === ",") {
            e.preventDefault();
            commitAddChip();
          } else if (e.key === "Backspace" && addChipInput.value === "" && entry.items.length > 0) {
            e.preventDefault();
            const nextItems = entry.items.slice(0, -1);
            commitPatch(
              entryIdx,
              entry.key,
              nextItems,
              "list",
              `.fm-row[data-entry-idx="${entryIdx}"] .fm-chip-add-input`
            );
          }
        });
        addChipInput.addEventListener("blur", () => {
          if (addChipInput.value.trim()) {
            commitAddChip();
          }
        });
        chipsWrap.appendChild(addChipInput);
        valCell.appendChild(chipsWrap);
      } else {
        const valInput = document.createElement("input");
        valInput.type = "text";
        valInput.className = "fm-value-input";
        valInput.value = entry.value === undefined || entry.value === null ? "" : String(entry.value);
        valInput.placeholder = entry.type === "date" ? "YYYY-MM-DD" : "Empty";
        if (entry.type === "number") {
          valInput.inputMode = "decimal";
        }
        valInput.spellcheck = false;
        valInput.setAttribute("aria-label", entry.key);
        if (this.readOnly) {
          valInput.readOnly = true;
          valInput.addEventListener("paste", (e) => {
            e.preventDefault();
            this._guardReadOnly?.();
          });
          valInput.addEventListener("cut", (e) => {
            e.preventDefault();
            this._guardReadOnly?.();
          });
          valInput.addEventListener("keydown", (e) => {
            if (isReadOnlyEditKey(e)) {
              e.preventDefault();
              this._guardReadOnly?.();
            }
          });
        }

        const originalStr = valInput.value;
        const commitValue = (focusNextRow = false) => {
          const nextRaw = valInput.value;
          if (nextRaw === originalStr) {
            if (focusNextRow) {
              const nextInput = fmRow.nextElementSibling?.querySelector(
                ".fm-value-input, .fm-key-input"
              );
              nextInput?.focus();
            }
            return;
          }
          let nextType = entry.type;
          let nextVal = nextRaw;
          if (entry.type === "number") {
            const trimmed = nextRaw.trim();
            if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(trimmed)) {
              nextVal = Number(trimmed);
            } else {
              nextType = "text";
            }
          }
          const focusSel = focusNextRow
            ? `.fm-row[data-entry-idx="${entryIdx + 1}"] .fm-value-input`
            : null;
          commitPatch(entryIdx, entry.key, nextVal, nextType, focusSel);
        };

        valInput.addEventListener("blur", () => commitValue(false));
        valInput.addEventListener("keydown", (e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            commitValue(true);
          } else if (e.key === "Escape") {
            e.preventDefault();
            valInput.value = originalStr;
            valInput.blur();
          }
        });
        valCell.appendChild(valInput);
      }

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "fm-row-delete";
      delBtn.title = "Remove property";
      delBtn.setAttribute("aria-label", `Remove ${entry.key}`);
      delBtn.textContent = "×";
      delBtn.addEventListener("click", () => {
        if (this._guardReadOnly?.()) return;
        const b = this.blocks[this.indexOfBlockId(block.id)];
        if (!b) return;
        const nextRaw = removeFrontmatterProperty(b.raw || "", entryIdx);
        if (nextRaw === (b.raw || "")) return;
        this.withBlockUndo(block.id, () => {
          b.raw = nextRaw;
        });
        this.onDirty();
        this.render();
      });

      fmRow.appendChild(keyCell);
      fmRow.appendChild(valCell);
      fmRow.appendChild(delBtn);
      rowsEl.appendChild(fmRow);
    });

    card.appendChild(rowsEl);

    const addPropBtn = document.createElement("button");
    addPropBtn.type = "button";
    addPropBtn.className = "fm-add-btn";
    addPropBtn.textContent = "+ Add property";
    addPropBtn.addEventListener("click", () => {
      if (this._guardReadOnly?.()) return;
      const b = this.blocks[this.indexOfBlockId(block.id)];
      if (!b) return;
      const existingKeys = new Set(parseFrontmatterEntries(b.raw || "").map((e) => e.key));
      let newKey = "property";
      let n = 2;
      while (existingKeys.has(newKey)) {
        newKey = `property_${n}`;
        n += 1;
      }
      this.withBlockUndo(block.id, () => {
        b.raw = addFrontmatterProperty(b.raw || "", newKey, "");
      });
      this.onDirty();
      this.render();
      const nextCardRow = this.containerEl.querySelector(
        `.block-row[data-id="${CSS.escape(block.id)}"]`
      );
      const keyInputs = nextCardRow?.querySelectorAll(".fm-key-input");
      const lastKeyInput = keyInputs?.[keyInputs.length - 1];
      if (lastKeyInput) {
        lastKeyInput.focus();
        lastKeyInput.select();
      }
    });
    card.appendChild(addPropBtn);

    return card;
  },

  createRawCard(block, idx) {
    const card = document.createElement("div");
    card.className = "block-raw-card";

    const header = document.createElement("div");
    header.className = "raw-card-header";
    const badge = document.createElement("span");
    badge.className = "raw-card-badge";
    badge.textContent = "Raw Markdown";
    header.appendChild(badge);
    card.appendChild(header);

    const ta = document.createElement("textarea");
    ta.className = "raw-markdown-textarea";
    ta.readOnly = Boolean(this.readOnly);
    ta.spellcheck = false;
    ta.value = block.raw || "";
    const autoResize = () => {
      ta.style.height = "auto";
      ta.style.height = `${Math.max(38, ta.scrollHeight)}px`;
    };
    requestAnimationFrame(autoResize);

    ta.addEventListener("paste", (e) => {
      if (this.readOnly) {
        e.preventDefault();
        this._guardReadOnly?.();
      }
    });
    ta.addEventListener("cut", (e) => {
      if (this.readOnly) {
        e.preventDefault();
        this._guardReadOnly?.();
      }
    });
    ta.addEventListener("input", () => {
      if (this.readOnly) {
        ta.value = block.raw || "";
        this._guardReadOnly?.();
        return;
      }
      const b = this.blocks[this.indexOfBlockId(block.id)];
      if (b) {
        const prev = b.raw ?? "";
        b.raw = ta.value;
        this.recordTextUndo(block.id, "raw", prev, ta.value, { coalesce: true });
      }
      autoResize();
      this.onDirty();
    });

    ta.addEventListener("blur", () => {
      this.resetTypingUndoGroup();
    });

    ta.addEventListener("keydown", (e) => {
      if (this.readOnly && isReadOnlyEditKey(e)) {
        e.preventDefault();
        this._guardReadOnly?.();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
        e.preventDefault();
        const curIdx = this.blocks.findIndex((x) => x.id === block.id);
        if (curIdx !== -1) this.insertParagraphAfter(curIdx);
        return;
      }
      if (e.key === "ArrowUp" && ta.selectionStart === 0 && ta.selectionEnd === 0) {
        const curIdx = this.blocks.findIndex((x) => x.id === block.id);
        const prev = this.findPreviousVisibleBlock(curIdx);
        if (prev) {
          e.preventDefault();
          this.focusBlock(prev.id, "end");
        }
        return;
      }
      if (
        e.key === "ArrowDown" &&
        ta.selectionStart === ta.value.length &&
        ta.selectionEnd === ta.value.length
      ) {
        const curIdx = this.blocks.findIndex((x) => x.id === block.id);
        const next = this.findNextVisibleBlock(curIdx);
        if (next) {
          e.preventDefault();
          this.focusBlock(next.id, "start");
        }
      }
    });

    card.appendChild(ta);
    return card;
  },

  openImageCaption(blockId) {
    if (this._guardReadOnly?.()) return;
    this.flushPendingRender();
    const row = this.containerEl.querySelector(`.block-row[data-id="${CSS.escape(blockId)}"]`);
    const caption = row?.querySelector(".block-image-caption");
    if (!caption) return;
    caption.hidden = false;
    caption.classList.add("has-caption");
    caption.focus();
    const end = caption.value.length;
    caption.setSelectionRange(end, end);
  },

  clearImageCaption(blockId) {
    if (this._guardReadOnly?.()) return;
    const curIdx = this.indexOfBlockId(blockId);
    if (curIdx === -1) return;
    const block = this.blocks[curIdx];
    if (!block.alt) return;
    this.withBlockUndo(block.id, () => {
      block.alt = "";
    });
    this.render(block.id, "start");
    this.onDirty();
  },

  createImageCard(block, idx) {
    const card = document.createElement("div");
    card.className = "block-image-card";
    card.tabIndex = 0;

    const frame = document.createElement("div");
    frame.className = "block-image-frame";
    frame.addEventListener("mousedown", () => {
      if (document.activeElement !== card) {
        card.focus({ preventScroll: true });
      }
    });

    const img = document.createElement("img");
    img.className = "block-image-el";
    img.alt = block.alt || "";
    img.draggable = false;

    const actionsBar = document.createElement("div");
    actionsBar.className = "image-actions-bar";

    const zoomBtn = document.createElement("button");
    zoomBtn.type = "button";
    zoomBtn.className = "image-action-btn image-zoom-btn";
    zoomBtn.title = "View larger";
    zoomBtn.setAttribute("aria-label", "View larger");
    zoomBtn.hidden = true;
    zoomBtn.innerHTML = EXPAND_ICON_SVG;

    const captionBtn = document.createElement("button");
    captionBtn.type = "button";
    captionBtn.className = "image-action-btn image-caption-btn";
    captionBtn.title = block.alt ? "Edit caption" : "Add caption";
    captionBtn.textContent = "Caption";
    captionBtn.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.openImageCaption(block.id);
    });

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "image-delete-btn";
    delBtn.title = "Delete image";
    delBtn.textContent = "×";
    delBtn.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (this._guardReadOnly?.()) return;
      const curIdx = this.blocks.findIndex((b) => b.id === block.id);
      if (curIdx !== -1) this.deleteBlock(curIdx);
    });

    actionsBar.appendChild(zoomBtn);
    actionsBar.appendChild(captionBtn);
    actionsBar.appendChild(delBtn);

    const errBox = document.createElement("div");
    errBox.className = "block-image-error";
    errBox.hidden = true;
    errBox.textContent = `Image not found: ${block.src}`;

    let remoteGateEl = null;
    let resolvedIsSvg = isSvgImageSource("", block.src);
    const isImageReadyForZoom = () => {
      if (img.hidden || !errBox.hidden) return false;
      if (remoteGateEl && !remoteGateEl.hidden) return false;
      const activeSrc = img.currentSrc || img.src || "";
      return Boolean(activeSrc && img.complete && img.naturalWidth > 0 && img.naturalHeight > 0);
    };
    const syncImageZoomReady = () => {
      const ready = isImageReadyForZoom();
      zoomBtn.hidden = !ready;
      img.classList.toggle("is-zoomable", ready);
    };
    const openImageViewer = (triggerEl) => {
      if (!isImageReadyForZoom()) return;
      const activeSrc = img.currentSrc || img.src || "";
      this.onOpenImageViewer?.({
        kind: "image",
        src: activeSrc,
        alt: img.alt || block.alt || "",
        naturalWidth: img.naturalWidth,
        naturalHeight: img.naturalHeight,
        isSvg: resolvedIsSvg || isSvgImageSource(activeSrc, block.src),
        triggerEl,
      });
    };
    zoomBtn.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    zoomBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      openImageViewer(zoomBtn);
    });
    img.addEventListener("dblclick", (e) => {
      e.preventDefault();
      e.stopPropagation();
      openImageViewer(card);
    });
    img.addEventListener("load", () => {
      syncImageZoomReady();
    });

    const srcInfo = classifyImageSrc(block.src);
    if (srcInfo.kind === "remote") {
      const grantKey = this.makeRemoteImageGrantKey(this.docGen, block);
      const grant = this._remoteImageGrants?.get(grantKey);
      if (grant?.blobUrl) {
        img.src = grant.blobUrl;
      } else {
        img.hidden = true;
        const gate = document.createElement("div");
        gate.className = "block-image-remote-gate";
        remoteGateEl = gate;
        const hostLabel = srcInfo.host || "remote host";
        const titleEl = document.createElement("div");
        titleEl.className = "block-image-remote-title";
        titleEl.textContent = srcInfo.isHttps
          ? `Remote image blocked (${hostLabel})`
          : `Blocked insecure remote image (${hostLabel || "non-HTTPS"})`;
        const metaEl = document.createElement("div");
        metaEl.className = "block-image-remote-meta";
        metaEl.textContent = srcInfo.isHttps
          ? "External image requests are blocked by default for privacy."
          : "Only HTTPS remote images can be loaded after explicit approval.";
        gate.appendChild(titleEl);
        gate.appendChild(metaEl);

        if (srcInfo.isHttps && typeof this.onLoadRemoteImage === "function") {
          const loadBtn = document.createElement("button");
          loadBtn.type = "button";
          loadBtn.className = "secondary-btn block-image-remote-btn";
          loadBtn.textContent = `Load once (${hostLabel})`;
          loadBtn.addEventListener("mousedown", (e) => {
            e.preventDefault();
            e.stopPropagation();
          });
          loadBtn.addEventListener("click", async (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (loadBtn.disabled) return;
            const startGen = this.docGen;
            const startId = block.id;
            const startSrc = block.src;
            const startKey = this.makeRemoteImageGrantKey(startGen, block);
            loadBtn.disabled = true;
            loadBtn.textContent = `Loading from ${hostLabel}...`;
            try {
              const payload = await this.onLoadRemoteImage(startSrc);
              const stillActive =
                this.docGen === startGen &&
                gate.isConnected &&
                this.blocks.some((b) => b.id === startId && b.src === startSrc);
              if (!stillActive) return;
              const b64 = String(payload?.bytes_base64 || "");
              const mime = String(payload?.mime || "");
              if (!b64 || !mime.startsWith("image/")) {
                throw new Error("Invalid remote image payload");
              }
              const binStr = atob(b64);
              const bytes = new Uint8Array(binStr.length);
              for (let i = 0; i < binStr.length; i++) {
                bytes[i] = binStr.charCodeAt(i);
              }
              const blobUrl = URL.createObjectURL(new Blob([bytes], { type: mime }));
              if (this.docGen !== startGen || !img.isConnected) {
                URL.revokeObjectURL(blobUrl);
                return;
              }
              this.revokeRemoteImageUrl(startKey);
              this._remoteImageGrants.set(startKey, { blobUrl });
              resolvedIsSvg = resolvedIsSvg || /^image\/svg/i.test(mime);
              img.src = blobUrl;
              img.hidden = false;
              gate.hidden = true;
              errBox.hidden = true;
              syncImageZoomReady();
            } catch (err) {
              if (this.docGen !== startGen || !gate.isConnected) return;
              loadBtn.disabled = false;
              loadBtn.textContent = `Retry load (${hostLabel})`;
              metaEl.textContent = String(err || "Remote image download failed");
            }
          });
          gate.appendChild(loadBtn);
        }
        frame.appendChild(gate);
      }
    } else if (srcInfo.kind === "data") {
      if (srcInfo.isAllowedData) {
        img.src = block.src;
      } else {
        img.hidden = true;
        errBox.textContent = "Blocked unsupported data URL image";
        errBox.hidden = false;
      }
    } else if (srcInfo.kind === "invalid") {
      img.hidden = true;
      errBox.textContent = `Blocked unsupported image URI: ${block.src}`;
      errBox.hidden = false;
    } else {
      const cached = this.getCachedImageUrl?.(block.src);
      if (cached) {
        applySvgImageSizing(img, frame, cached);
        img.src = cached;
      } else if (this.onResolveImageUrl) {
        const startGen = this.docGen;
        this.onResolveImageUrl(block.src)
          .then((url) => {
            if (this.docGen !== startGen) return;
            if (url && img.isConnected) {
              applySvgImageSizing(img, frame, url);
              img.src = url;
            } else if (!url && errBox.isConnected) {
              img.hidden = true;
              errBox.hidden = false;
            }
          })
          .catch(() => {
            if (this.docGen !== startGen) return;
            if (errBox.isConnected) {
              img.hidden = true;
              errBox.hidden = false;
            }
          });
      }
    }

    img.addEventListener("error", () => {
      img.hidden = true;
      errBox.hidden = false;
      syncImageZoomReady();
    });
    syncImageZoomReady();

    frame.appendChild(img);
    frame.appendChild(actionsBar);
    frame.appendChild(errBox);
    card.appendChild(frame);

    const caption = document.createElement("input");
    caption.type = "text";
    caption.className = "block-image-caption";
    caption.readOnly = Boolean(this.readOnly);
    caption.placeholder = "Add a caption...";
    caption.value = block.alt || "";
    caption.hidden = !block.alt;
    if (block.alt) caption.classList.add("has-caption");

    caption.addEventListener("paste", (e) => {
      if (this.readOnly) {
        e.preventDefault();
        this._guardReadOnly?.();
      }
    });
    caption.addEventListener("cut", (e) => {
      if (this.readOnly) {
        e.preventDefault();
        this._guardReadOnly?.();
      }
    });
    caption.addEventListener("input", () => {
      if (this.readOnly) {
        caption.value = block.alt || "";
        this._guardReadOnly?.();
        return;
      }
      const b = this.blocks[this.indexOfBlockId(block.id)];
      if (!b) return;
      const prevAlt = b.alt ?? "";
      b.alt = caption.value;
      this.recordTextUndo(block.id, "alt", prevAlt, caption.value, { coalesce: true });
      img.alt = caption.value;
      captionBtn.title = caption.value ? "Edit caption" : "Add caption";
      caption.classList.toggle("has-caption", Boolean(caption.value));
      this.onDirty();
    });
    caption.addEventListener("blur", () => {
      this.resetTypingUndoGroup();
      if (!caption.value.trim()) {
        caption.hidden = true;
        caption.classList.remove("has-caption");
      }
    });
    caption.addEventListener("keydown", (e) => {
      if (this.readOnly && isReadOnlyEditKey(e)) {
        e.preventDefault();
        this._guardReadOnly?.();
        return;
      }
      if (e.key === "Enter") {
        e.preventDefault();
        if (!caption.value.trim()) {
          caption.hidden = true;
          caption.classList.remove("has-caption");
        }
        const curIdx = this.blocks.findIndex((x) => x.id === block.id);
        if (curIdx !== -1) {
          const next = this.findNextVisibleBlock(curIdx);
          if (next && next.type === "paragraph") {
            this.focusBlock(next.id, "start");
          } else {
            this.insertParagraphAfter(curIdx);
          }
        }
      } else if (e.key === "Escape") {
        e.preventDefault();
        if (!caption.value.trim()) {
          caption.hidden = true;
          caption.classList.remove("has-caption");
        }
        card.focus();
      }
    });

    card.appendChild(caption);

    card.addEventListener("keydown", (e) => {
      if (document.activeElement === caption) return;
      const curIdx = this.blocks.findIndex((x) => x.id === block.id);
      if (curIdx === -1) return;
      const cur = this.blocks[curIdx];

      if (e.key === "Tab" && !e.ctrlKey && !e.metaKey && !e.altKey) {
        if (this.readOnly) return;
        if (e.shiftKey) {
          if ((Number(cur.indent) || 0) > 0) {
            e.preventDefault();
            this.withBlockUndo(cur.id, () => {
              const nextIndent = Math.max(0, (Number(cur.indent) || 0) - 2);
              if (nextIndent > 0) cur.indent = nextIndent;
              else delete cur.indent;
            });
            this.render(cur.id, "start");
            this.onDirty();
            return;
          }
          const { depths } = this.computeVisibility();
          if ((depths[curIdx] || 0) > 0) {
            e.preventDefault();
            this.withBlockUndo(cur.id, () => {
              cur.outdent = (cur.outdent || 0) + 1;
            });
            this.render(cur.id, "start");
            this.onDirty();
            this.onCollapseChange(this.getCollapsedIndices());
            return;
          }
        } else if ((cur.outdent || 0) > 0) {
          e.preventDefault();
          this.withBlockUndo(cur.id, () => {
            if (cur.outdent > 1) cur.outdent -= 1;
            else delete cur.outdent;
          });
          this.render(cur.id, "start");
          this.onDirty();
          this.onCollapseChange(this.getCollapsedIndices());
          return;
        } else if (curIdx > 0) {
          e.preventDefault();
          this.withBlockUndo(cur.id, () => {
            cur.indent = Math.min(12, (Number(cur.indent) || 0) + 2);
          });
          this.render(cur.id, "start");
          this.onDirty();
          return;
        }
      }

      if (e.key === "Enter") {
        e.preventDefault();
        if (this._guardReadOnly?.()) return;
        this.insertParagraphAfter(curIdx);
      } else if (e.key === "Backspace" || e.key === "Delete") {
        e.preventDefault();
        if (this._guardReadOnly?.()) return;
        this.deleteBlock(curIdx);
      } else if (e.key === "ArrowUp") {
        const prev = this.findPreviousVisibleBlock(curIdx);
        if (prev) {
          e.preventDefault();
          this.focusBlock(prev.id, "end");
        }
      } else if (e.key === "ArrowDown") {
        const next = this.findNextVisibleBlock(curIdx);
        if (next) {
          e.preventDefault();
          this.focusBlock(next.id, "start");
        }
      }
    });

    return card;
  },
};
