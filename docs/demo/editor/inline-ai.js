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

import { escapeHtml } from "../inline.js";
import { hydrateMathElements } from "../math.js";
import { handleMermaidBlockClick, hydrateMermaidElements } from "../mermaid.js";
import { formatRuntimeProviderInfo } from "../ai/context.js";
import { renderAssistantMarkdown } from "../ai/edits.js";
import { PROVIDER_PRESETS, getActiveProfile, syncActiveProfileFields } from "../ai/models.js";

export const INLINE_AI_PRESETS = {
  create: [
    { label: "Continue writing", prompt: "Continue writing naturally from the current context." },
    { label: "Brainstorm ideas", prompt: "Brainstorm concise, practical ideas for this section." },
    { label: "Summarize note", prompt: "Write a concise summary of the note so far." },
    { label: "Outline section", prompt: "Draft a clean Markdown outline for this section." },
  ],
  edit: [
    { label: "Improve writing", prompt: "Improve clarity, flow, and tone while preserving meaning." },
    { label: "Fix spelling & grammar", prompt: "Fix spelling, grammar, and punctuation errors." },
    { label: "Make shorter", prompt: "Make this more concise without losing key information." },
    { label: "Simplify", prompt: "Simplify the wording so it is easy to scan and understand." },
    { label: "Turn into bullets", prompt: "Convert this into a concise Markdown bullet list." },
  ],
};

export function buildInlineAiRequest({
  prompt,
  mode = "create",
  selectedText = "",
  selectedBlocksText = "",
  contextBefore = "",
  contextAfter = "",
  currentFile = "",
}) {
  const systemPrompt = [
    "You are Frobbly Inline AI for Skillweaver.",
    "Output ONLY clean Markdown ready to insert or replace directly in the user's note.",
    "Do NOT include conversational preamble, sign-offs, surrounding outer quotes, or ```skillweaver-edits JSON wrappers.",
    "Preserve [[wikilinks]], inline formatting, and LaTeX math ($...$ / $$...$$) where appropriate.",
    "Do not use em-dashes.",
  ].join(" ");

  const parts = [];
  if (currentFile) {
    parts.push(`Current note: ${currentFile}`);
  }

  if (mode === "selection" && selectedText) {
    if (contextBefore) parts.push(`Context before:\n${contextBefore}`);
    parts.push(`Selected text to edit:\n${selectedText}`);
    if (contextAfter) parts.push(`Context after:\n${contextAfter}`);
  } else if (mode === "blocks" && selectedBlocksText) {
    if (contextBefore) parts.push(`Context before:\n${contextBefore}`);
    parts.push(`Selected block(s) to edit:\n${selectedBlocksText}`);
    if (contextAfter) parts.push(`Context after:\n${contextAfter}`);
  } else {
    if (contextBefore) parts.push(`Context before cursor:\n${contextBefore}`);
    if (contextAfter) parts.push(`Context after cursor:\n${contextAfter}`);
  }

  parts.push(`Instruction: ${String(prompt || "").trim()}`);

  return {
    systemPrompt,
    userMessage: parts.join("\n\n"),
  };
}

function tauriListen(eventName, handler) {
  const listenFn = window.__TAURI__?.event?.listen;
  if (!listenFn) return Promise.resolve(() => {});
  return listenFn(eventName, handler);
}

/**
 * Notion-style floating inline AI prompt and streaming preview controller for BlockEditor.
 */
export class InlineAiController {
  constructor(
    { containerEl, scrollEl },
    {
      invoke = null,
      getNoteContext = null,
      onApplyResult = null,
      onContinueInSidebar = null,
      onOpenAiSettings = null,
      onSpaceDismissed = null,
      onToast = null,
      isSidebarStreaming = null,
    }
  ) {
    this.containerEl = containerEl;
    this.scrollEl = scrollEl;
    this.invoke = invoke;
    this.getNoteContext = getNoteContext;
    this.onApplyResult = onApplyResult;
    this.onContinueInSidebar = onContinueInSidebar;
    this.onOpenAiSettings = onOpenAiSettings;
    this.onSpaceDismissed = onSpaceDismissed;
    this.onToast = onToast;
    this.isSidebarStreaming = isSidebarStreaming;

    this.session = null;
    this.activeRequestId = null;
    this.isStreaming = false;
    this.responseText = "";
    this.lastPrompt = "";
    this.errorText = "";
    this._previewRaf = null;

    this.prefsLoaded = false;
    this.ready = false;
    this.activeModelLabel = "";
    this._prefsCheckPromise = null;

    this.popoverEl = document.createElement("div");
    this.popoverEl.className = "popover inline-ai-popover";
    this.popoverEl.hidden = true;
    this.popoverEl.setAttribute("role", "dialog");
    this.popoverEl.setAttribute("aria-label", "Inline Frobbly");
    this.popoverEl.innerHTML = `
      <div class="inline-ai-head">
        <span class="inline-ai-badge">Frobbly</span>
        <input class="inline-ai-input" type="text" placeholder="Ask Frobbly to write or edit..." autocomplete="off" />
        <span class="inline-ai-model-chip" hidden></span>
        <button class="inline-ai-send-btn" type="button" title="Run (Enter)">Run</button>
        <button class="inline-ai-stop-btn" type="button" hidden>Stop</button>
      </div>
      <div class="inline-ai-presets"></div>
      <div class="inline-ai-notice" hidden></div>
      <div class="inline-ai-preview" hidden></div>
      <div class="inline-ai-actions" hidden></div>
    `;
    document.body.appendChild(this.popoverEl);

    this.inputEl = this.popoverEl.querySelector(".inline-ai-input");
    this.modelChipEl = this.popoverEl.querySelector(".inline-ai-model-chip");
    this.sendBtn = this.popoverEl.querySelector(".inline-ai-send-btn");
    this.stopBtn = this.popoverEl.querySelector(".inline-ai-stop-btn");
    this.presetsEl = this.popoverEl.querySelector(".inline-ai-presets");
    this.noticeEl = this.popoverEl.querySelector(".inline-ai-notice");
    this.previewEl = this.popoverEl.querySelector(".inline-ai-preview");
    this.actionsEl = this.popoverEl.querySelector(".inline-ai-actions");

    this.bindEvents();
    this.initStreamListener();
    this.refreshProfileStatus();
  }

  bindEvents() {
    this.sendBtn.addEventListener("click", () => this.submit());
    this.stopBtn.addEventListener("click", () => this.stop());

    this.inputEl.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        e.stopPropagation();
        this.submit();
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (this.isStreaming) {
          this.stop();
        } else {
          this.close(true);
        }
        return;
      }
      if (
        e.key === "Backspace" &&
        !this.inputEl.value &&
        this.session?.trigger === "space" &&
        !this.isStreaming &&
        !this.responseText
      ) {
        e.preventDefault();
        e.stopPropagation();
        const bid = this.session.blockId;
        this.close(true);
        if (bid) this.onSpaceDismissed?.(bid);
      }
    });

    this.presetsEl.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-preset-idx]");
      if (!btn || this.isStreaming) return;
      const list = this.getPresetsForMode();
      const item = list[Number(btn.dataset.presetIdx)];
      if (!item) return;
      this.inputEl.value = item.prompt;
      this.submit(item.prompt);
    });

    this.noticeEl.addEventListener("click", (e) => {
      if (e.target.closest("[data-inline-open-settings]")) {
        this.close(false);
        this.onOpenAiSettings?.();
      }
    });

    this.previewEl.addEventListener("click", (e) => {
      handleMermaidBlockClick(e, this.onToast);
    });

    this.actionsEl.addEventListener("click", async (e) => {
      const btn = e.target.closest("[data-inline-action]");
      if (!btn || !this.session) return;
      const act = btn.dataset.inlineAction;
      if (act === "accept" || act === "replace" || act === "insert_below") {
        const currentSession = this.session;
        const markdown = this.responseText.trim();
        this.close(false);
        if (markdown) {
          await this.onApplyResult?.({
            mode: currentSession.mode,
            action: act,
            blockId: currentSession.blockId || null,
            blockIds: currentSession.blockIds || [],
            beforeMd: currentSession.beforeMd || "",
            afterMd: currentSession.afterMd || "",
            markdown,
          });
        }
      } else if (act === "retry") {
        if (this.lastPrompt) {
          await this.submit(this.lastPrompt);
        }
      } else if (act === "sidebar") {
        const prompt = this.lastPrompt || this.inputEl.value.trim();
        const response = this.responseText.trim();
        const noteCtx = this.getNoteContext?.() || {};
        this.close(false);
        await this.onContinueInSidebar?.({
          prompt,
          response,
          sourceFile: noteCtx.currentFile || null,
        });
      } else if (act === "discard") {
        this.close(true);
      }
    });

    document.addEventListener("mousedown", (e) => {
      if (this.popoverEl.hidden) return;
      if (this.popoverEl.contains(e.target)) return;
      if (this.isStreaming || this.responseText.trim()) return;
      this.close(false);
    });

    window.addEventListener("skillweaver:ai-prefs-changed", () => {
      this.refreshProfileStatus();
    });
    window.addEventListener("resize", () => {
      if (!this.popoverEl.hidden) this.reposition();
    });
  }

  async initStreamListener() {
    await tauriListen("ai-stream", (event) => {
      const payload = event?.payload;
      if (!payload || !this.activeRequestId || payload.request_id !== this.activeRequestId) {
        return;
      }
      if (payload.kind === "delta") {
        this.responseText += payload.text || "";
        this.schedulePreviewRender();
      } else if (payload.kind === "error") {
        this.cancelPreviewRaf();
        this.errorText = payload.text || "Frobbly request failed";
        this.finishStreaming();
      } else if (payload.kind === "done") {
        this.cancelPreviewRaf();
        this.finishStreaming();
      }
    });
  }

  hasReadyProfile() {
    return this.ready;
  }

  async refreshProfileStatus() {
    if (!this.invoke) return false;
    if (this._prefsCheckPromise) return this._prefsCheckPromise;
    this._prefsCheckPromise = (async () => {
      try {
        const loaded = await this.invoke("get_ai_prefs");
        const prefs = syncActiveProfileFields(loaded || {});
        const profiles = Array.isArray(prefs.profiles) ? prefs.profiles : [];
        const active = getActiveProfile(prefs);
        const preset = PROVIDER_PRESETS[active.provider] || PROVIDER_PRESETS.openai;
        const hasKey = !preset.needsKey || Boolean(active.api_key?.trim());
        const hasModel = Boolean(active.model?.trim());
        this.ready = Boolean((profiles.length || hasKey) && hasKey && hasModel);
        this.activeProvider = active.provider || "";
        this.activeModelLabel = hasModel ? active.model.trim() : "";
        this.prefsLoaded = true;
        this.syncHeaderState();
      } catch {
        this.prefsLoaded = true;
        this.ready = false;
      } finally {
        this._prefsCheckPromise = null;
      }
      return this.ready;
    })();
    return this._prefsCheckPromise;
  }

  syncHeaderState() {
    if (this.activeModelLabel) {
      this.modelChipEl.textContent = this.activeModelLabel;
      this.modelChipEl.title = this.activeModelLabel;
      this.modelChipEl.hidden = false;
    } else {
      this.modelChipEl.hidden = true;
    }
  }

  isOpen() {
    return Boolean(this.session && !this.popoverEl.hidden);
  }

  getPresetsForMode() {
    return this.session?.mode === "create" ? INLINE_AI_PRESETS.create : INLINE_AI_PRESETS.edit;
  }

  renderPresets() {
    const items = this.getPresetsForMode();
    this.presetsEl.innerHTML = items
      .map(
        (item, idx) =>
          `<button class="inline-ai-preset-btn" type="button" data-preset-idx="${idx}">${escapeHtml(item.label)}</button>`
      )
      .join("");
    this.presetsEl.hidden = this.isStreaming || Boolean(this.responseText.trim());
  }

  open(session) {
    if (!session) return;
    if (this.isStreaming) {
      this.stop();
    }
    this.session = session;
    this.activeRequestId = null;
    this.isStreaming = false;
    this.responseText = "";
    this.lastPrompt = "";
    this.errorText = "";
    this.inputEl.value = "";
    this.inputEl.placeholder =
      session.mode === "create"
        ? "Ask Frobbly to write anything..."
        : "Ask Frobbly how to edit this selection...";

    this.syncHeaderState();
    this.renderPresets();
    this.renderState();

    this.popoverEl.hidden = false;
    this.reposition();
    this.inputEl.focus();

    if (!this.prefsLoaded) {
      this.refreshProfileStatus().then(() => {
        if (this.isOpen()) {
          this.renderState();
        }
      });
    }
  }

  reposition() {
    const rect = this.session?.anchorRect;
    if (!rect || this.popoverEl.hidden) return;
    const popRect = this.popoverEl.getBoundingClientRect();
    const width = popRect.width || 480;
    const height = popRect.height || 140;
    const left = Math.max(12, Math.min(window.innerWidth - width - 12, rect.left));
    let top = rect.bottom + 6;
    if (top + height > window.innerHeight - 12 && rect.top - height - 6 >= 12) {
      top = rect.top - height - 6;
    }
    top = Math.max(12, Math.min(window.innerHeight - height - 12, top));
    this.popoverEl.style.left = `${left}px`;
    this.popoverEl.style.top = `${top}px`;
  }

  cancelPreviewRaf() {
    if (this._previewRaf !== null) {
      cancelAnimationFrame(this._previewRaf);
      this._previewRaf = null;
    }
  }

  schedulePreviewRender() {
    if (this._previewRaf !== null) return;
    this._previewRaf = requestAnimationFrame(() => {
      this._previewRaf = null;
      this.renderState();
    });
  }

  renderState() {
    if (!this.session) return;
    this.sendBtn.hidden = this.isStreaming;
    this.stopBtn.hidden = !this.isStreaming;
    this.presetsEl.hidden = this.isStreaming || Boolean(this.responseText.trim());

    if (this.prefsLoaded && !this.ready && !this.isStreaming && !this.responseText) {
      this.noticeEl.innerHTML =
        `<span>Configure an AI provider key and model first.</span>` +
        `<button class="inline-ai-mini-btn" type="button" data-inline-open-settings="1">Open AI Settings</button>`;
      this.noticeEl.hidden = false;
    } else if (this.errorText) {
      this.noticeEl.innerHTML = `<span class="inline-ai-err">${escapeHtml(this.errorText)}</span>`;
      this.noticeEl.hidden = false;
    } else {
      this.noticeEl.hidden = true;
      this.noticeEl.innerHTML = "";
    }

    if (this.isStreaming || this.responseText) {
      this.previewEl.hidden = false;
      if (this.responseText) {
        this.previewEl.innerHTML = renderAssistantMarkdown(this.responseText);
        hydrateMathElements(this.previewEl);
        hydrateMermaidElements(this.previewEl);
      } else {
        this.previewEl.innerHTML = `<span class="inline-ai-thinking">Writing...</span>`;
      }
      this.previewEl.scrollTop = this.previewEl.scrollHeight;
    } else {
      this.previewEl.hidden = true;
      this.previewEl.innerHTML = "";
    }

    if (!this.isStreaming && this.responseText.trim()) {
      const primaryAction = this.session.mode === "create" ? "accept" : "replace";
      const primaryLabel = this.session.mode === "create" ? "Accept" : "Replace";
      this.actionsEl.innerHTML = `
        <button class="inline-ai-primary-btn" type="button" data-inline-action="${primaryAction}">${primaryLabel}</button>
        <button class="inline-ai-mini-btn" type="button" data-inline-action="insert_below">Insert below</button>
        <button class="inline-ai-mini-btn" type="button" data-inline-action="retry">Try again</button>
        <button class="inline-ai-mini-btn" type="button" data-inline-action="sidebar">Continue in sidebar</button>
        <button class="inline-ai-mini-btn inline-ai-discard-btn" type="button" data-inline-action="discard">Discard</button>
      `;
      this.actionsEl.hidden = false;
    } else if (!this.isStreaming && this.errorText) {
      this.actionsEl.innerHTML = `
        <button class="inline-ai-mini-btn" type="button" data-inline-action="retry">Try again</button>
        <button class="inline-ai-mini-btn inline-ai-discard-btn" type="button" data-inline-action="discard">Discard</button>
      `;
      this.actionsEl.hidden = false;
    } else {
      this.actionsEl.hidden = true;
      this.actionsEl.innerHTML = "";
    }

    this.reposition();
  }

  async submit(overridePrompt = null) {
    if (!this.session || this.isStreaming) return;
    const prompt = String(overridePrompt ?? this.inputEl.value).trim();
    if (!prompt) {
      this.inputEl.focus();
      return;
    }

    if (this.isSidebarStreaming?.()) {
      this.onToast?.("Wait for the sidebar AI response to finish", true);
      return;
    }

    await this.refreshProfileStatus();
    if (!this.ready) {
      this.renderState();
      return;
    }

    const noteCtx = this.getNoteContext?.() || {};
    const { systemPrompt, userMessage } = buildInlineAiRequest({
      prompt,
      mode: this.session.mode,
      selectedText: this.session.selectedMd || "",
      selectedBlocksText: this.session.selectedBlocksText || "",
      contextBefore: this.session.contextBefore || "",
      contextAfter: this.session.contextAfter || "",
      currentFile: noteCtx.currentFile || "",
    });

    const reqId = `inline-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    this.activeRequestId = reqId;
    this.isStreaming = true;
    this.lastPrompt = prompt;
    this.responseText = "";
    this.errorText = "";
    this.renderState();

    try {
      await this.invoke("ai_chat_stream", {
        request: {
          request_id: reqId,
          system_prompt: systemPrompt,
          stable_context: formatRuntimeProviderInfo(this.activeProvider, this.activeModelLabel) || null,
          messages: [{ role: "user", content: userMessage }],
          enable_vault_tools: false,
          context_paths: [],
        },
      });
    } catch (err) {
      this.errorText = String(err);
      this.finishStreaming();
    }
  }

  async stop() {
    if (!this.isStreaming) return;
    this.cancelPreviewRaf();
    try {
      await this.invoke?.("ai_cancel_stream");
    } catch {
      // Ignore cancel error
    }
    this.finishStreaming();
  }

  finishStreaming() {
    this.cancelPreviewRaf();
    this.isStreaming = false;
    this.activeRequestId = null;
    this.renderState();
  }

  close(restoreFocus = false) {
    if (this.isStreaming) {
      this.stop();
    }
    this.cancelPreviewRaf();
    const blockId = this.session?.blockId || null;
    this.session = null;
    this.activeRequestId = null;
    this.responseText = "";
    this.errorText = "";
    this.popoverEl.hidden = true;
    if (restoreFocus && blockId) {
      this.onSpaceDismissed?.(blockId, true);
    }
  }
}
