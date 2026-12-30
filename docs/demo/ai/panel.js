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
import {
  STATIC_SYSTEM_PROMPT,
  buildContextPayload,
  buildOutgoingHistory,
  formatRuntimeProviderInfo,
  getContextBudgets,
} from "./context.js";
import {
  extractEditFences,
  extractSkillFences,
  parseEditOps,
  parseSkillProposal,
  renderAssistantContentHtml,
  renderUserMessageHtml,
  stripEditFences,
} from "./edits.js";
import { AiHistoryDrawer } from "./history.js";
import {
  AiMentionPopover,
  createAiMentionLinkEl,
  createAiSkillChipEl,
  handleComposerChipBackspace,
  insertPlainTextIntoComposer,
  normalizeEmptyComposer,
  serializeComposerToPrompt,
} from "./mentions.js";
import {
  AiModelPicker,
  PROVIDER_PRESETS,
  getActiveProfile,
  getProviderModelPlaceholder,
  syncActiveProfileFields,
} from "./models.js";
import { AiSkillsDrawer } from "./skills.js";
import { AiTurnRail } from "./turns.js";
import { aiChatMethods } from "./chats.js";
import { aiComposerMethods } from "./composer.js";
import { aiProfileMethods } from "./profiles.js";

function tauriListen(eventName, handler) {
  const listenFn = window.__TAURI__?.event?.listen;
  if (!listenFn) return Promise.resolve(() => {});
  return listenFn(eventName, handler);
}

export function resolveAiToolPermissions(prefs, storage) {
  let vaultTools;
  let webSearch;
  let migrated = false;

  if (typeof prefs?.ai_enable_vault_tools === "boolean") {
    vaultTools = prefs.ai_enable_vault_tools;
  } else {
    let raw = null;
    try {
      raw = storage?.getItem?.("skillweaver.ai.vaultTools") ?? null;
    } catch {
      raw = null;
    }
    vaultTools = raw !== "0" && raw !== "false";
    if (raw !== null) migrated = true;
  }

  if (typeof prefs?.ai_enable_web_search === "boolean") {
    webSearch = prefs.ai_enable_web_search;
  } else {
    let raw = null;
    try {
      raw = storage?.getItem?.("skillweaver.ai.webSearch") ?? null;
    } catch {
      raw = null;
    }
    webSearch = raw === "1" || raw === "true";
    if (raw !== null) migrated = true;
  }

  return { vaultTools, webSearch, migrated };
}

/**
 * Right-side BYOK AI chat drawer with block/selection chips, skills, vault search, and Accept/Reject edits.
 */
export class AiPanel {
  constructor(
    {
      panelEl,
      resizerEl,
      toggleBtn,
      historyBtn,
      historyDrawerEl,
      newChatBtn,
      historySearchEl,
      historyListEl,
      skillsBtn,
      skillsDrawerEl,
      modelBadgeEl,
      modelPopoverEl,
      settingsBtn,
      clearBtn,
      closeBtn,
      settingsDrawerEl,
      profilesListEl,
      addProfileBtn,
      profileFormEl,
      profileNameInput,
      providerSelect,
      apiKeyInput,
      toggleKeyVisBtn,
      baseUrlInput,
      modelInput,
      pickModelBtn,
      fetchModelsBtn,
      cancelProfileBtn,
      saveSettingsBtn,
      webSearchProviderSelect,
      webSearchKeyField,
      webSearchApiKeyInput,
      toggleWebSearchKeyBtn,
      webSearchUrlField,
      webSearchBaseUrlInput,
      testWebSearchBtn,
      saveWebSearchBtn,
      webSearchStatusEl,
      vaultBannerEl,
      turnRailEl,
      turnPreviewEl,
      messagesEl,
      chipsEl,
      mentionPopoverEl,
      inputEl,
      sendBtn,
      stopBtn,
    },
    {
      invoke,
      getCurrentContext,
      onResizeEnd,
      onApplyEdits,
      onInsertMarkdown,
      onOpenLink,
      onOpenRawFile,
      onVaultChanged,
      onConfirmDeleteSkill,
      onToast,
      onClearEditorSelection,
      onPromptRenameChat,
      onBeforeOpen,
      onOpenStateChange,
      onToolPermissionsChange,
    }
  ) {
    this.panelEl = panelEl;
    this.resizerEl = resizerEl;
    this.toggleBtn = toggleBtn;
    this.settingsBtn = settingsBtn;
    this.settingsDrawerEl = settingsDrawerEl;
    this.profilesListEl = profilesListEl;
    this.addProfileBtn = addProfileBtn;
    this.profileFormEl = profileFormEl;
    this.profileNameInput = profileNameInput;
    this.providerSelect = providerSelect;
    this.apiKeyInput = apiKeyInput;
    this.toggleKeyVisBtn = toggleKeyVisBtn;
    this.baseUrlInput = baseUrlInput;
    this.modelInput = modelInput;
    this.cancelProfileBtn = cancelProfileBtn;
    this.webSearchProviderSelect = webSearchProviderSelect;
    this.webSearchKeyField = webSearchKeyField;
    this.webSearchApiKeyInput = webSearchApiKeyInput;
    this.toggleWebSearchKeyBtn = toggleWebSearchKeyBtn;
    this.webSearchUrlField = webSearchUrlField;
    this.webSearchBaseUrlInput = webSearchBaseUrlInput;
    this.testWebSearchBtn = testWebSearchBtn;
    this.saveWebSearchBtn = saveWebSearchBtn;
    this.webSearchStatusEl = webSearchStatusEl;
    this.vaultBannerEl = vaultBannerEl;
    this.messagesEl = messagesEl;
    this.chipsEl = chipsEl;
    this.inputEl = inputEl;
    this.sendBtn = sendBtn;
    this.stopBtn = stopBtn;

    this.invoke = invoke;
    this.getCurrentContext = getCurrentContext;
    this.onResizeEnd = onResizeEnd;
    this.onApplyEdits = onApplyEdits;
    this.onInsertMarkdown = onInsertMarkdown;
    this.onOpenLink = onOpenLink;
    this.onOpenRawFile = onOpenRawFile;
    this.onVaultChanged = onVaultChanged;
    this.onConfirmDeleteSkill = onConfirmDeleteSkill;
    this.onToast = onToast;
    this.onClearEditorSelection = onClearEditorSelection;
    this.onBeforeOpen = onBeforeOpen;
    this.onOpenStateChange = onOpenStateChange;
    this.onToolPermissionsChange = onToolPermissionsChange || null;

    this.openState = false;
    this.prefs = {
      provider: "openai",
      api_key: "",
      base_url: PROVIDER_PRESETS.openai.baseUrl,
      model: "",
      active_profile_id: null,
      profiles: [],
      web_search_provider: "duckduckgo",
      web_search_api_key: "",
      web_search_base_url: "",
    };
    this.prefsLoaded = false;
    this._prefsLoadPromise = null;
    this._intentionalNewChat = false;
    this.editingProfileId = null;
    this.profileFormOpen = false;

    this.includeCurrentPage = true;
    this.searchFolder = true;
    this.enableVaultTools = true;
    this.enableWebSearch = false;
    try {
      const storedToolsPref = localStorage.getItem("skillweaver.ai.vaultTools");
      if (storedToolsPref === "0" || storedToolsPref === "false") {
        this.enableVaultTools = false;
      }
      const storedWebPref = localStorage.getItem("skillweaver.ai.webSearch");
      if (storedWebPref === "1" || storedWebPref === "true") {
        this.enableWebSearch = true;
      }
    } catch {
      // Ignore storage access errors
    }
    this.pinnedAttachments = []; // { id, kind: "block"|"selection", label, blockId, anchorId, text }
    this.liveSelectedBlocks = [];
    this.skills = [];
    this.skillsLoaded = false;
    this.pinnedSkillIds = [];
    this.messages = []; // { id, role, content, createdAt?, error?, sourceFile?, finishReason?, proposalStates? }
    this.activeChatId = null;
    this.activeChatTitle = "";
    this.activeChatPinned = false;
    this.activeChatCreatedAt = 0;
    this.activeChatVaultPath = "";
    this.activeChatVaultName = "";
    this._lastSyncedVaultPath = "";

    this._streamRaf = null;
    this._pendingStreamMsgId = null;
    this._autoScrollLocked = true;
    this._applyingProposal = false;
    this.activeRequestId = null;
    this.isStreaming = false;

    this.modelPicker = new AiModelPicker(
      {
        panelEl,
        modelBadgeEl,
        modelPopoverEl,
        settingsDrawerEl,
        providerSelect,
        apiKeyInput,
        baseUrlInput,
        modelInput,
        pickModelBtn,
        fetchModelsBtn,
      },
      {
        invoke,
        getPrefs: () => this.prefs,
        setPrefs: (next) => {
          this.prefs = next;
        },
        getEditingProfileId: () => this.editingProfileId,
        onProfileChanged: () => {
          this.renderProfilesList();
        },
        onToast,
      }
    );

    this.historyDrawer = new AiHistoryDrawer(
      { historyBtn, historyDrawerEl, newChatBtn, historySearchEl, historyListEl },
      {
        invoke,
        getCurrentContext,
        getActiveChatId: () => this.activeChatId,
        onBeforeOpen: () => {
          if (!this.settingsDrawerEl.hidden) {
            this.settingsDrawerEl.hidden = true;
            this.settingsBtn?.classList.remove("active");
          }
          if (this.skillsDrawer.isDrawerOpen()) {
            this.skillsDrawer.toggle(false);
          }
          this.modelPicker.close();
          this.turnRail.hidePreview();
        },
        onOpenChat: (chatId) => this.openChat(chatId),
        onStartNewChat: () => this.startNewChat(),
        onActiveMetaChanged: ({ title, pinned }) => {
          if (title !== undefined) this.activeChatTitle = title;
          if (pinned !== undefined) this.activeChatPinned = pinned;
        },
        onActiveChatDeleted: async () => {
          this.setLastChatIdForVault(this.getCurrentContext?.()?.vaultPath || "", null);
          this.startNewChat({ intentional: true });
          await this.historyDrawer.toggle(true);
        },
        onPromptRenameChat,
        onToast,
      }
    );

    this.skillsDrawer = new AiSkillsDrawer(
      { skillsBtn, skillsDrawerEl },
      {
        invoke,
        getCurrentContext,
        getSkills: () => this.skills,
        setSkills: (list, opts) => this.setSkills(list, opts),
        getPinnedSkillIds: () => this.pinnedSkillIds,
        onTogglePinSkill: (skill, forceState = null) =>
          this.togglePinSkill(skill, forceState, true),
        onInsertSkillMention: (skill) => this.insertSkillMentionInComposer(skill),
        onHarvestChat: () => this.harvestSkillFromChat(),
        onOpenRawFile,
        onVaultChanged,
        onBeforeOpen: () => {
          if (!this.settingsDrawerEl.hidden) {
            this.settingsDrawerEl.hidden = true;
            this.settingsBtn?.classList.remove("active");
          }
          if (this.historyDrawer.isDrawerOpen()) {
            this.historyDrawer.toggle(false);
          }
          this.modelPicker.close();
          this.turnRail.hidePreview();
        },
        onOpenStateChange: () => this.renderChips(),
        onConfirmDelete: onConfirmDeleteSkill,
        onToast,
      }
    );

    this.turnRail = new AiTurnRail({ turnRailEl, turnPreviewEl, messagesEl });

    this.mentions = new AiMentionPopover({
      inputEl,
      mentionPopoverEl,
      getPages: () => this.getCurrentContext?.().pages || [],
      searchPagesRemote: (q) => this.invoke("search_pages_quick", { query: q, limit: 25 }),
      getCurrentFile: () => this.getCurrentContext?.().currentFile || "",
      getSkills: () => this.skills,
      getPinnedSkillIds: () => this.pinnedSkillIds,
      onPinSkill: (skill) => {
        const nowPinned = this.togglePinSkill(skill, null, true);
        this.onToast?.(
          nowPinned ? `Pinned @${skill.slug} to conversation` : `Unpinned @${skill.slug}`
        );
      },
      onCreateSkill: (query) => {
        this.skillsDrawer.openCreateForm({
          slug: query,
          name: query,
        });
      },
    });

    settingsBtn.addEventListener("click", () => this.toggleSettings());
    clearBtn.addEventListener("click", () => this.startNewChat());
    closeBtn.addEventListener("click", () => this.close());

    this.messagesEl.addEventListener(
      "scroll",
      () => {
        if (this.isStreaming) {
          this._autoScrollLocked = this.isNearBottom(48);
        }
        this.turnRail.scheduleActiveUpdate();
      },
      { passive: true }
    );
    this.messagesEl.addEventListener("click", (e) => this.handleMessagesClick(e));

    toggleKeyVisBtn.addEventListener("click", () => {
      this.apiKeyInput.type = this.apiKeyInput.type === "password" ? "text" : "password";
      this.syncKeyVisibilityButton(this.apiKeyInput, this.toggleKeyVisBtn, "API key");
    });

    this.addProfileBtn?.addEventListener("click", () => {
      this.openProfileForm(null);
    });

    this.cancelProfileBtn?.addEventListener("click", () => {
      this.profileFormOpen = false;
      this.editingProfileId = null;
      this.syncProfileFormVisibility();
    });

    this.providerSelect.addEventListener("change", () => {
      const nextProvider = this.providerSelect.value;
      const preset = PROVIDER_PRESETS[nextProvider];
      this.modelInput.placeholder = getProviderModelPlaceholder(nextProvider);
      if (preset) {
        this.baseUrlInput.value = preset.baseUrl;
        const best = this.modelPicker.getBestCachedModel(
          nextProvider,
          preset.baseUrl,
          this.editingProfileId
        );
        this.modelInput.value = best ? best.id : "";
      }
    });

    saveSettingsBtn.addEventListener("click", () => this.saveSettings());
    this.webSearchProviderSelect?.addEventListener("change", () => {
      this.syncWebSearchFieldsVisibility?.();
      this.setWebSearchStatus?.("", false);
    });
    this.toggleWebSearchKeyBtn?.addEventListener("click", () => {
      if (this.webSearchApiKeyInput) {
        this.webSearchApiKeyInput.type =
          this.webSearchApiKeyInput.type === "password" ? "text" : "password";
        this.syncKeyVisibilityButton(
          this.webSearchApiKeyInput,
          this.toggleWebSearchKeyBtn,
          "search API key"
        );
      }
    });
    this.testWebSearchBtn?.addEventListener("click", () => this.testWebSearchSettings?.());
    this.saveWebSearchBtn?.addEventListener("click", () => this.saveWebSearchSettings?.());

    this.sendBtn.addEventListener("click", () => this.send());
    this.stopBtn.addEventListener("click", () => this.cancel());

    this.inputEl.addEventListener("keydown", (e) => {
      if (this.mentions.handleKeydown(e)) {
        return;
      }
      if (handleComposerChipBackspace(this.inputEl, e)) {
        this.mentions.inspectCaret();
        return;
      }
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        this.send();
      }
    });

    this.inputEl.addEventListener("input", () => {
      normalizeEmptyComposer(this.inputEl);
      this.mentions.inspectCaret();
    });

    this.inputEl.addEventListener("paste", (e) => {
      e.preventDefault();
      const text = e.clipboardData?.getData("text/plain") || "";
      if (text) {
        insertPlainTextIntoComposer(this.inputEl, text);
        normalizeEmptyComposer(this.inputEl);
        this.mentions.inspectCaret();
      }
    });

    this.inputEl.addEventListener("click", () => this.mentions.inspectCaret());
    this.inputEl.addEventListener("keyup", (e) => {
      if (
        e.key === "ArrowLeft" ||
        e.key === "ArrowRight" ||
        e.key === "Home" ||
        e.key === "End"
      ) {
        this.mentions.inspectCaret();
      }
    });

    this.initResizer();
    this.initStreamListener();
    this.modelPicker.updateHeader();
    this.renderVaultOwnershipBanner?.();
    this.renderChips();
    this.renderMessages();
  }


  isNearBottom(thresholdPx = 48) {
    if (!this.messagesEl) return true;
    const { scrollHeight, scrollTop, clientHeight } = this.messagesEl;
    return scrollHeight - scrollTop - clientHeight <= thresholdPx;
  }

  cancelPendingStreamRender() {
    if (this._streamRaf !== null) {
      cancelAnimationFrame(this._streamRaf);
      this._streamRaf = null;
    }
    this._pendingStreamMsgId = null;
  }

  scheduleStreamRender(msgId) {
    this._pendingStreamMsgId = msgId;
    if (this._streamRaf !== null) return;
    this._streamRaf = requestAnimationFrame(() => {
      this._streamRaf = null;
      const targetId = this._pendingStreamMsgId;
      this._pendingStreamMsgId = null;
      const msg = this.messages.find((m) => m.id === targetId);
      if (!msg) return;

      const rowEl = this.messagesEl?.querySelector(`.ai-msg[data-msg-id="${CSS.escape(msg.id)}"]`);
      const bubbleEl = rowEl?.querySelector(".ai-bubble");
      if (bubbleEl) {
        bubbleEl.innerHTML = renderAssistantContentHtml(msg, true);
        hydrateMathElements(bubbleEl);
        hydrateMermaidElements(bubbleEl);
        if (this._autoScrollLocked) {
          this.messagesEl.scrollTop = this.messagesEl.scrollHeight;
        }
      } else {
        this.renderMessages(this._autoScrollLocked);
      }
    });
  }

  async initStreamListener() {
    await tauriListen("ai-stream", (event) => {
      const payload = event?.payload;
      if (!payload || payload.request_id !== this.activeRequestId) return;

      const msg = this.messages.find((m) => m.id === payload.request_id);
      if (!msg) return;

      if (payload.kind === "delta") {
        msg.content += payload.text;
        this.scheduleStreamRender(msg.id);
      } else if (payload.kind === "tool_call") {
        if (!Array.isArray(msg.toolCalls)) msg.toolCalls = [];
        msg.toolCalls.push({
          id: payload.tool_call_id || `tc-${msg.toolCalls.length}`,
          name: payload.tool_name || "tool",
          args: payload.tool_args || "",
          status: "running",
          toolStatus: "running",
          durationMs: null,
          error: null,
          outputPreview: null,
        });
        this.scheduleStreamRender(msg.id);
      } else if (payload.kind === "tool_result") {
        if (!Array.isArray(msg.toolCalls)) msg.toolCalls = [];
        const callId = payload.tool_call_id;
        let target = callId ? msg.toolCalls.find((c) => c.id === callId) : null;
        if (!target) {
          for (let i = msg.toolCalls.length - 1; i >= 0; i--) {
            if (msg.toolCalls[i].status === "running" && msg.toolCalls[i].name === payload.tool_name) {
              target = msg.toolCalls[i];
              break;
            }
          }
        }
        if (target) {
          target.status = payload.tool_ok === false ? "error" : "done";
          target.toolStatus = payload.tool_status || (payload.tool_ok === false ? "error" : "ok");
          target.durationMs = payload.duration_ms ?? null;
          target.outputPreview = payload.output_preview ?? null;
          if (payload.tool_ok === false && payload.text) {
            target.error = payload.text;
          }
        } else {
          msg.toolCalls.push({
            id: callId || `tc-${msg.toolCalls.length}`,
            name: payload.tool_name || "tool",
            args: payload.tool_args || "",
            status: payload.tool_ok === false ? "error" : "done",
            toolStatus: payload.tool_status || (payload.tool_ok === false ? "error" : "ok"),
            durationMs: payload.duration_ms ?? null,
            error: payload.tool_ok === false ? payload.text || "Error" : null,
            outputPreview: payload.output_preview ?? null,
          });
        }
        this.scheduleStreamRender(msg.id);
      } else if (payload.kind === "edit_proposal") {
        if (!Array.isArray(msg.toolEditProposals)) msg.toolEditProposals = [];
        const parsedOps = parseEditOps(payload.text || "");
        msg.toolEditProposals.push({ rawJson: payload.text || "", ops: parsedOps });
        this.scheduleStreamRender(msg.id);
      } else if (payload.kind === "approval_request") {
        if (!Array.isArray(msg.pendingApprovals)) msg.pendingApprovals = [];
        msg.pendingApprovals.push({
          id: payload.approval_id || "",
          toolName: payload.tool_name || "fetch_url",
          target: payload.approval_target || "",
          reason: payload.text || "Allow web request?",
          status: "pending",
        });
        this.scheduleStreamRender(msg.id);
      } else if (payload.kind === "error") {
        this.cancelPendingStreamRender();
        msg.error = payload.text || "Request failed";
        this.finishStreaming();
      } else if (payload.kind === "done") {
        this.cancelPendingStreamRender();
        if (payload.finish_reason) {
          msg.finishReason = payload.finish_reason;
        }
        if (Array.isArray(payload.evidence_paths)) {
          msg.evidencePaths = payload.evidence_paths;
        }
        this.finishStreaming();
      }
    });
  }

  finishStreaming() {
    this.cancelPendingStreamRender();
    this.isStreaming = false;
    this.activeRequestId = null;
    this.sendBtn.hidden = false;
    this.stopBtn.hidden = true;
    this.renderMessages(this._autoScrollLocked);
    this.persistActiveChat();
  }

  initResizer() {
    let dragging = false;
    let startX = 0;
    let startWidth = 340;

    this.resizerEl.addEventListener("mousedown", (e) => {
      if (!this.openState || this.panelEl.classList.contains("is-overlay")) return;
      dragging = true;
      startX = e.clientX;
      startWidth = this.panelEl.getBoundingClientRect().width;
      this.resizerEl.classList.add("dragging");
      document.body.style.cursor = "col-resize";
      e.preventDefault();
    });

    window.addEventListener("mousemove", (e) => {
      if (!dragging) return;
      const next = Math.min(560, Math.max(260, Math.round(startWidth - (e.clientX - startX))));
      this.panelEl.style.width = `${next}px`;
    });

    window.addEventListener("mouseup", () => {
      if (!dragging) return;
      dragging = false;
      this.resizerEl.classList.remove("dragging");
      document.body.style.cursor = "";
      const width = Math.round(this.panelEl.getBoundingClientRect().width);
      this.onResizeEnd?.(width);
    });
  }

  setWidth(width) {
    const clamped = Math.min(560, Math.max(260, Number(width) || 340));
    this.panelEl.style.width = `${clamped}px`;
  }

  isOpen() {
    return this.openState;
  }

  handleEscape() {
    if (this.mentions?.mentionPopoverEl && !this.mentions.mentionPopoverEl.hidden) {
      this.mentions.close();
      return true;
    }
    if (this.modelPicker?.isOpen?.()) {
      this.modelPicker.close();
      return true;
    }
    if (this.settingsDrawerEl && !this.settingsDrawerEl.hidden) {
      if (this.profileFormOpen) {
        this.profileFormOpen = false;
        this.editingProfileId = null;
        this.syncProfileFormVisibility?.();
      } else {
        this.toggleSettings?.(false);
      }
      return true;
    }
    if (this.historyDrawer?.isDrawerOpen?.()) {
      this.historyDrawer.toggle(false);
      return true;
    }
    if (this.skillsDrawer?.isDrawerOpen?.()) {
      this.skillsDrawer.toggle(false);
      return true;
    }
    return false;
  }

  async open() {
    this.onBeforeOpen?.();
    this.openState = true;
    this.panelEl.hidden = false;
    this.resizerEl.hidden = false;
    this.toggleBtn?.classList.add("active");
    this.onOpenStateChange?.(true);
    await this.ensurePrefsLoaded();
    if (!this.activeChatId && this.messages.length === 0 && !this._intentionalNewChat) {
      const vaultPath = this.getCurrentContext?.()?.vaultPath || "";
      if (vaultPath) {
        await this.syncActiveVault(vaultPath);
      }
    }
    this.modelPicker.updateHeader();
    this.renderVaultOwnershipBanner?.();
    this.renderChips();
    this.inputEl.focus();
  }

  close() {
    this.openState = false;
    this.panelEl.classList?.remove("is-overlay");
    this.panelEl.hidden = true;
    this.resizerEl.hidden = true;
    this.toggleBtn?.classList.remove("active");
    this.mentions.close();
    this.modelPicker.close();
    this.turnRail.hidePreview();
    this.onOpenStateChange?.(false);
  }

  toggle() {
    if (this.openState) this.close();
    else this.open();
  }

  async cancel() {
    this.cancelPendingStreamRender();
    try {
      await this.invoke("ai_cancel_stream");
    } catch {
      // Ignore cancel errors
    }
    this.finishStreaming();
  }

  async send(overridePrompt = null) {
    this.mentions.close();
    const isManualSend = overridePrompt === null;
    const prompt = isManualSend
      ? serializeComposerToPrompt(this.inputEl).trim()
      : String(overridePrompt).trim();
    if (!prompt || this.isStreaming) return;

    await this.ensurePrefsLoaded();
    const preset = PROVIDER_PRESETS[this.prefs.provider] || PROVIDER_PRESETS.openai;
    if (preset.needsKey && !this.prefs.api_key?.trim()) {
      this.toggleSettings(true);
      const active = getActiveProfile(this.prefs);
      this.openProfileForm(active.id ? active : null);
      this.apiKeyInput.focus();
      this.onToast?.("Enter your API key first", true);
      return;
    }
    if (!this.prefs.model?.trim()) {
      this.toggleSettings(true);
      const active = getActiveProfile(this.prefs);
      this.openProfileForm(active.id ? active : null);
      this.modelPicker.openPopover("settings", false);
      this.onToast?.("Pick an AI model first", true);
      return;
    }

    if (isManualSend) {
      this.inputEl.innerHTML = "";
    }

    const currentCtx = this.getCurrentContext?.() || {};
    const useVaultTools = Boolean(this.enableVaultTools && currentCtx.vaultPath);
    const useWebSearch = Boolean(this.enableWebSearch);
    const sourceFile = currentCtx.currentFile || null;
    const nowMs = Date.now();
    this.messages.push({ id: `u-${nowMs}`, role: "user", content: prompt, createdAt: nowMs });
    const reqId = `ai-${nowMs.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    this.messages.push({
      id: reqId,
      role: "assistant",
      content: "",
      createdAt: nowMs,
      sourceFile,
      toolCalls: [],
      proposalStates: {},
    });

    this.activeRequestId = reqId;
    this.isStreaming = true;
    this._autoScrollLocked = true;
    this.sendBtn.hidden = true;
    this.stopBtn.hidden = false;
    this.renderMessages(true);
    this.persistActiveChat();

    let ctxPayload;
    try {
      ctxPayload = await buildContextPayload({
        ctx: currentCtx,
        userPrompt: prompt,
        provider: this.prefs?.provider,
        model: this.prefs?.model,
        includeCurrentPage: this.includeCurrentPage,
        searchFolder: this.searchFolder,
        useVaultTools,
        useWebSearch,
        liveSelectedBlocks: this.liveSelectedBlocks,
        pinnedAttachments: this.pinnedAttachments,
        skills: this.skills,
        pinnedSkillIds: this.pinnedSkillIds,
        invoke: this.invoke,
      });
    } catch (err) {
      ctxPayload = {
        systemPrompt: STATIC_SYSTEM_PROMPT,
        stableContext: formatRuntimeProviderInfo(this.prefs?.provider, this.prefs?.model),
        dynamicContext: "",
        budgets: getContextBudgets(this.prefs?.provider),
      };
      console.error("Context payload failed:", err);
    }

    const historyMsgs = buildOutgoingHistory({
      messages: this.messages,
      dynamicContext: ctxPayload.dynamicContext,
      maxHistoryChars: ctxPayload.budgets?.maxHistoryChars || 16000,
    });

    try {
      const openNotePayload =
        currentCtx.currentFile && Array.isArray(currentCtx.blocks)
          ? {
              rel_path: currentCtx.currentFile,
              blocks: currentCtx.blocks.map((b) => ({
                id: b.id,
                block_id: b.block_id || null,
                type: b.type || "paragraph",
                content: typeof b.content === "string" ? b.content : null,
                raw: typeof b.raw === "string" ? b.raw : null,
                level: typeof b.level === "number" ? b.level : null,
                checked: typeof b.checked === "boolean" ? b.checked : null,
                language: typeof b.language === "string" ? b.language : null,
                rows: Array.isArray(b.rows) ? b.rows : null,
                alignments: Array.isArray(b.alignments) ? b.alignments : null,
                src: typeof b.src === "string" ? b.src : null,
                alt: typeof b.alt === "string" ? b.alt : null,
              })),
            }
          : null;
      await this.invoke("ai_chat_stream", {
        request: {
          request_id: reqId,
          system_prompt: ctxPayload.systemPrompt,
          stable_context: ctxPayload.stableContext || null,
          messages: historyMsgs,
          enable_vault_tools: useVaultTools,
          enable_web_search: useWebSearch,
          context_paths: Array.isArray(ctxPayload.contextPaths) ? ctxPayload.contextPaths : [],
          open_note: openNotePayload,
        },
      });
    } catch (err) {
      const msg = this.messages.find((m) => m.id === reqId);
      if (msg) msg.error = String(err);
      this.finishStreaming();
    }
  }

  harvestSkillFromChat() {
    if (this.isStreaming) {
      this.onToast?.("Wait for the current response to finish", true);
      return;
    }
    if (!this.messages.length) {
      this.skillsDrawer.openCreateForm({});
      this.onToast?.("Start a conversation to harvest from, or create a skill manually here");
      return;
    }
    if (this.skillsDrawer.isDrawerOpen()) {
      this.skillsDrawer.toggle(false);
    }
    this.send(
      "Harvest the reusable workflow, rules, and patterns from our conversation above into a clean Skillweaver skill proposal using ```skillweaver-skill."
    );
  }

  async continueFromCutoff() {
    if (this.isStreaming) return;
    await this.send("Continue from the exact cutoff. Do not repeat text already written.");
  }

  async retryPartialReply(msgId) {
    if (this.isStreaming) return;
    const idx = this.messages.findIndex((m) => m.id === msgId);
    if (idx < 0) return;
    let userIdx = -1;
    for (let i = idx - 1; i >= 0; i--) {
      if (this.messages[i].role === "user") {
        userIdx = i;
        break;
      }
    }
    if (userIdx < 0) return;
    const prompt = String(this.messages[userIdx].content || "").trim();
    if (!prompt) return;
    await this.ensurePrefsLoaded();
    const preset = PROVIDER_PRESETS[this.prefs.provider] || PROVIDER_PRESETS.openai;
    if (preset.needsKey && !this.prefs.api_key?.trim()) {
      this.onToast?.("Enter your API key first", true);
      return;
    }
    if (!this.prefs.model?.trim()) {
      this.onToast?.("Pick an AI model first", true);
      return;
    }
    this.messages.splice(userIdx, idx - userIdx + 1);
    await this.send(prompt);
  }

  async handleMessagesClick(e) {
    const approvalBtn = e.target.closest("[data-approval-decision]");
    if (approvalBtn) {
      const approvalId = approvalBtn.dataset.approvalId || "";
      const approved = approvalBtn.dataset.approvalDecision === "allow";
      const msg = this.messages.find((m) => m.id === approvalBtn.dataset.approvalMsg);
      const item = msg?.pendingApprovals?.find((a) => a.id === approvalId);
      if (item && item.status === "pending") {
        item.status = approved ? "allowed" : "denied";
        this.renderMessages(false);
        this.invoke("ai_resolve_tool_approval", { approvalId, approved }).catch(() => {});
      }
      return;
    }
    const continueBtn = e.target.closest("[data-stream-continue]");
    if (continueBtn) {
      await this.continueFromCutoff();
      return;
    }
    const retryBtn = e.target.closest("[data-stream-retry]");
    if (retryBtn) {
      await this.retryPartialReply(retryBtn.dataset.streamRetry || "");
      return;
    }

    const toolInspectBtn = e.target.closest("[data-tool-inspect], [data-tool-close]");
    if (toolInspectBtn) {
      const msgId = toolInspectBtn.dataset.toolInspect || toolInspectBtn.dataset.toolClose;
      const idx = Number(toolInspectBtn.dataset.toolIdx);
      const msg = this.messages.find((m) => m.id === msgId);
      if (msg && Number.isInteger(idx) && idx >= 0) {
        if (!msg._expandedTools) msg._expandedTools = {};
        if (toolInspectBtn.dataset.toolClose !== undefined) {
          msg._expandedTools[idx] = false;
        } else {
          msg._expandedTools[idx] = !msg._expandedTools[idx];
        }
        if (this.isStreaming && msg.id === this.activeRequestId) {
          this.scheduleStreamRender(msg.id);
        } else {
          const prevScroll = this.messagesEl.scrollTop;
          this.renderMessages(false);
          this.messagesEl.scrollTop = prevScroll;
        }
      }
      return;
    }

    const toolsSummary = e.target.closest(".ai-tools-summary");
    if (toolsSummary) {
      const detailsEl = toolsSummary.closest(".ai-tools-trace");
      const msg = this.messages.find((m) => m.id === detailsEl?.dataset.toolsMsg);
      if (msg) {
        msg._toolsCollapsed = Boolean(detailsEl.open);
      }
      return;
    }

    const extLink = e.target.closest(".ai-md-link");
    if (extLink) {
      e.preventDefault();
      const url = extLink.dataset.externalUrl || extLink.getAttribute("href") || "";
      if (url) {
        try {
          await this.invoke("open_external_url", { url });
        } catch {
          try {
            await navigator.clipboard.writeText(url);
            this.onToast?.(`Copied link: ${url}`, false);
          } catch {
            this.onToast?.(url, false);
          }
        }
      }
      return;
    }

    const refBtn = e.target.closest(".ai-ref-link");
    if (refBtn) {
      const target = refBtn.dataset.target;
      if (target) this.onOpenLink?.(target);
      return;
    }

    const skillLinkBtn = e.target.closest(".ai-inline-skill-btn");
    if (skillLinkBtn) {
      const slug = String(skillLinkBtn.dataset.skillSlug || "").toLowerCase();
      const matched = this.skills.find((s) => (s.slug || "").toLowerCase() === slug);
      if (matched) {
        this.skillsDrawer.openEditForm(matched);
      } else {
        this.onToast?.(`Skill @${slug} was not found`, true);
      }
      return;
    }

    const skillActBtn = e.target.closest("[data-skill-action]");
    if (skillActBtn) {
      await this.handleSkillProposalAction(
        skillActBtn.dataset.msg,
        Number(skillActBtn.dataset.skillProp),
        skillActBtn.dataset.skillAction
      );
      return;
    }

    const acceptBtn = e.target.closest(".ai-accept-btn[data-prop]");
    if (acceptBtn) {
      await this.handleProposalAction(acceptBtn.dataset.msg, acceptBtn.dataset.prop, true);
      return;
    }

    const rejectBtn = e.target.closest(".ai-reject-btn[data-prop]");
    if (rejectBtn) {
      await this.handleProposalAction(rejectBtn.dataset.msg, rejectBtn.dataset.prop, false);
      return;
    }

    const copyLatexBtn = e.target.closest("[data-copy-latex]");
    if (copyLatexBtn) {
      const latex = copyLatexBtn.dataset.copyLatex || "";
      try {
        await navigator.clipboard.writeText(latex);
        copyLatexBtn.textContent = "Copied!";
        this.onToast?.("Copied LaTeX");
        setTimeout(() => {
          if (copyLatexBtn.isConnected) copyLatexBtn.textContent = "Copy LaTeX";
        }, 1200);
      } catch {
        // Ignore clipboard error
      }
      return;
    }

    if (await handleMermaidBlockClick(e, this.onToast)) {
      return;
    }

    const copyBtn = e.target.closest("[data-copy]");
    if (copyBtn) {
      const msg = this.messages.find((m) => m.id === copyBtn.dataset.copy);
      if (!msg) return;
      const clean = stripEditFences(msg.content);
      try {
        await navigator.clipboard.writeText(clean);
        copyBtn.textContent = "Copied!";
        setTimeout(() => {
          if (copyBtn.isConnected) copyBtn.textContent = "Copy";
        }, 1200);
      } catch {
        // Ignore clipboard error
      }
      return;
    }

    const insertBtn = e.target.closest("[data-insert]");
    if (insertBtn) {
      const msg = this.messages.find((m) => m.id === insertBtn.dataset.insert);
      if (!msg) return;
      const clean = stripEditFences(msg.content);
      if (clean) this.onInsertMarkdown?.(clean);
      return;
    }

    const saveSkillBtn = e.target.closest("[data-save-skill]");
    if (saveSkillBtn) {
      const msg = this.messages.find((m) => m.id === saveSkillBtn.dataset.saveSkill);
      if (!msg) return;
      const clean = stripEditFences(msg.content);
      if (!clean) return;
      const headingMatch = clean.match(/^#{1,3}\s+(.+)$/m);
      const suggestedName = headingMatch ? headingMatch[1].trim().slice(0, 60) : "";
      this.skillsDrawer.openCreateForm({
        name: suggestedName,
        body: clean,
      });
      return;
    }

    if (e.target.closest("[data-open-settings]")) {
      this.toggleSettings(true);
      const active = getActiveProfile(this.prefs);
      this.openProfileForm(active.id ? active : null);
      this.modelInput.focus();
      return;
    }

    const switchBtn = e.target.closest("[data-switch-model]");
    if (switchBtn) {
      const suggested = switchBtn.dataset.switchModel;
      if (!suggested) return;
      const profiles = Array.isArray(this.prefs.profiles) ? this.prefs.profiles : [];
      const activeId = this.prefs.active_profile_id || profiles[0]?.id;
      const nextProfiles = profiles.map((p) =>
        p.id === activeId ? { ...p, model: suggested } : p
      );
      const nextPrefs = nextProfiles.length
        ? syncActiveProfileFields({
            ...this.prefs,
            active_profile_id: activeId,
            profiles: nextProfiles,
          })
        : { ...this.prefs, model: suggested };
      try {
        const saved = await this.invoke("save_ai_prefs", { prefs: nextPrefs });
        this.prefs = saved;
        this.modelInput.value = suggested;
        this.renderProfilesList();
        this.modelPicker.updateHeader();
        this.onToast?.(`Switched model to ${suggested}`);
        if (typeof window !== "undefined") {
          window.dispatchEvent(new CustomEvent("skillweaver:ai-prefs-changed"));
        }
      } catch (err) {
        this.onToast?.(`Failed to switch model: ${err}`, true);
      }
    }
  }

  renderMessages(scrollToBottom = false) {
    if (!this.messages.length) {
      this.turnRail.render([]);
      this.messagesEl.innerHTML = `
        <div class="ai-empty">
          <p><strong>Ask Frobbly</strong> anything about this page or your whole markdown folder.</p>
          <p class="ai-empty-hint">Click <code>⋮⋮</code> on any block -> <strong>Ask Frobbly</strong>, type <code>@skill</code>, <code>@@page</code>, or pin skills below.</p>
        </div>
      `;
      return;
    }

    const knownSkillSlugs = new Set(this.skills.map((s) => String(s.slug || "").toLowerCase()));
    const turns = [];
    const msgToTurn = new Map();
    for (let i = 0; i < this.messages.length; i++) {
      const m = this.messages[i];
      if (m.role === "user") {
        const nextMsg =
          i + 1 < this.messages.length && this.messages[i + 1].role === "assistant"
            ? this.messages[i + 1]
            : null;
        const turnIdx = turns.length;
        turns.push({
          turnIdx,
          userMsg: m,
          assistantMsg: nextMsg,
          createdAt: m.createdAt || nextMsg?.createdAt || 0,
        });
        msgToTurn.set(m.id, turnIdx);
        if (nextMsg) msgToTurn.set(nextMsg.id, turnIdx);
      }
    }

    this.messagesEl.innerHTML = this.messages
      .map((msg) => {
        const tIdx = msgToTurn.get(msg.id);
        const turnAttr = tIdx !== undefined ? ` data-turn-idx="${tIdx}"` : "";
        const msgAttr = ` data-msg-id="${escapeHtml(msg.id)}"`;
        if (msg.role === "user") {
          return `<div class="ai-msg ai-msg-user"${msgAttr}${turnAttr}><div class="ai-bubble">${renderUserMessageHtml(msg.content, knownSkillSlugs)}</div></div>`;
        }
        const isStreamingThis = this.isStreaming && msg.id === this.activeRequestId;
        let bodyHtml;
        if (msg.error) {
          const suggested = msg.error.match(/\buse\s+models\/([a-zA-Z0-9._-]+)/i)?.[1];
          const switchBtn = suggested
            ? `<button class="ai-mini-btn" data-switch-model="${escapeHtml(suggested)}" type="button">Switch to ${escapeHtml(suggested)}</button>`
            : "";
          bodyHtml = `
            <div class="ai-error">${escapeHtml(msg.error)}</div>
            <div class="ai-error-actions">
              ${switchBtn}
              <button class="ai-mini-btn" data-open-settings="1" type="button">Open Settings</button>
            </div>
          `;
        } else {
          bodyHtml = renderAssistantContentHtml(msg, isStreamingThis);
        }

        const showActions = !isStreamingThis && msg.content && !msg.error;
        const cleanPlain = stripEditFences(msg.content || "");
        const actionsHtml =
          showActions && cleanPlain
            ? `<div class="ai-msg-actions">
               <button class="ai-mini-btn" data-copy="${escapeHtml(msg.id)}" type="button">Copy</button>
               <button class="ai-mini-btn" data-insert="${escapeHtml(msg.id)}" type="button">Insert into note</button>
               <button class="ai-mini-btn" data-save-skill="${escapeHtml(msg.id)}" type="button" title="Save this response as a reusable Skill">Save as Skill</button>
             </div>`
            : "";

        return `
          <div class="ai-msg ai-msg-assistant"${msgAttr}${turnAttr}>
            <div class="ai-bubble">${bodyHtml}${actionsHtml}</div>
          </div>
        `;
      })
      .join("");

    this.turnRail.render(turns);
    hydrateMathElements(this.messagesEl);
    hydrateMermaidElements(this.messagesEl);

    if (scrollToBottom) {
      this.messagesEl.scrollTop = this.messagesEl.scrollHeight;
    }
    this.turnRail.updateActiveDot();
  }

  async handleSkillProposalAction(msgId, propIdx, action) {
    if (this._applyingProposal) return;
    const msg = this.messages.find((m) => m.id === msgId);
    if (!msg) return;

    const stateKey = `skill-${propIdx}`;
    if (action === "reject") {
      msg.proposalStates[stateKey] = "rejected";
      this.renderMessages();
      this.persistActiveChat();
      return;
    }

    const fences = extractSkillFences(msg.content);
    const targetFence = fences[propIdx];
    if (!targetFence) return;

    const proposal = parseSkillProposal(targetFence.rawJson);
    if (!proposal) return;

    if (action === "edit") {
      this.skillsDrawer.openCreateForm(proposal);
      return;
    }

    const ctx = this.getCurrentContext?.() || {};
    const effectiveScope =
      proposal.scope === "vault" && !ctx.vaultPath ? "global" : proposal.scope;

    this._applyingProposal = true;
    try {
      const saved = await this.invoke("ai_save_skill", {
        request: {
          slug: proposal.slug,
          name: proposal.name,
          description: proposal.description,
          scope: effectiveScope,
          body: proposal.body,
          original_id: null,
        },
      });
      const list = await this.invoke("ai_list_skills").catch(() => null);
      if (Array.isArray(list)) {
        this.skills = list;
        this.skillsLoaded = true;
      }

      const pinAfter = action === "save-pin";
      if (pinAfter) {
        this.togglePinSkill(saved.id, true, false);
      }

      msg.proposalStates[stateKey] = pinAfter ? "accepted-pinned" : "accepted";
      if (saved.scope === "vault") {
        this.onVaultChanged?.();
      }
      this.renderChips();
      this.skillsDrawer.refresh();
      this.renderMessages();
      this.persistActiveChat();
      this.onToast?.(
        pinAfter
          ? `Saved & pinned @${saved.slug}`
          : `Saved skill @${saved.slug} (${saved.scope})`
      );
    } catch (err) {
      this.onToast?.(`Failed to save skill: ${err}`, true);
    } finally {
      this._applyingProposal = false;
    }
  }

  async askAboutGraphNodes({ primaryNode, neighborNodes = [] }) {
    if (!primaryNode) return;
    await this.open();
    const ordered = [primaryNode, ...neighborNodes.slice(0, 8)].filter(
      (n) => n && n.exists
    );
    if (!ordered.length) {
      this.onToast?.("Create this page first before sending it to AI", true);
      return;
    }

    const existingTargets = new Set(
      Array.from(this.inputEl.querySelectorAll(".ai-inline-link")).map((el) =>
        String(el.dataset.target || "").toLowerCase()
      )
    );
    const existingSlugs = new Set(
      Array.from(this.inputEl.querySelectorAll(".ai-inline-skill")).map((el) =>
        String(el.dataset.skillSlug || "").toLowerCase()
      )
    );

    let added = 0;
    for (const node of ordered) {
      if (node.kind === "skill" && node.skill_slug) {
        const slugLower = node.skill_slug.toLowerCase();
        if (existingSlugs.has(slugLower)) continue;
        existingSlugs.add(slugLower);
        const matched = this.skills.find(
          (s) => (s.slug || "").toLowerCase() === slugLower
        );
        const chip = createAiSkillChipEl(
          node.skill_slug,
          matched?.id || "",
          matched?.description || ""
        );
        this.inputEl.appendChild(chip);
        this.inputEl.appendChild(document.createTextNode(" "));
        added++;
      } else if (node.rel_path) {
        const target = node.rel_path.replace(/\.md$/i, "");
        const targetLower = target.toLowerCase();
        if (existingTargets.has(targetLower)) continue;
        existingTargets.add(targetLower);
        const linkChip = createAiMentionLinkEl(target, node.label || "");
        this.inputEl.appendChild(linkChip);
        this.inputEl.appendChild(document.createTextNode(" "));
        added++;
      }
    }

    normalizeEmptyComposer(this.inputEl);
    const sel = window.getSelection();
    if (sel) {
      const range = document.createRange();
      range.selectNodeContents(this.inputEl);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
    }
    this.inputEl.focus();

    if (added > 0) {
      this.onToast?.(
        `Attached ${added} ${added === 1 ? "node" : "linked notes"} to AI composer`
      );
    }
  }

  async continueFromInlineAi({ prompt = "", response = "", sourceFile = null } = {}) {
    await this.open();
    const cleanPrompt = String(prompt || "").trim();
    const cleanResponse = String(response || "").trim();
    if (!cleanPrompt && !cleanResponse) return;
    const nowMs = Date.now();
    if (cleanPrompt) {
      this.messages.push({ id: `u-${nowMs}`, role: "user", content: cleanPrompt, createdAt: nowMs });
    }
    if (cleanResponse) {
      this.messages.push({
        id: `ai-${nowMs.toString(36)}-inl`,
        role: "assistant",
        content: cleanResponse,
        createdAt: nowMs + 1,
        sourceFile: sourceFile || null,
        toolCalls: [],
        proposalStates: {},
      });
    }
    this.renderMessages(true);
    await this.persistActiveChat();
    this.inputEl?.focus();
  }

  async handleProposalAction(msgId, propKey, accepted) {
    if (this._applyingProposal) return;
    const msg = this.messages.find((m) => m.id === msgId);
    if (!msg) return;

    if (!accepted) {
      msg.proposalStates[propKey] = "rejected";
      this.renderMessages();
      this.persistActiveChat();
      return;
    }

    let ops = null;
    if (typeof propKey === "string" && propKey.startsWith("t")) {
      const tIdx = Number(propKey.slice(1));
      const tp = msg.toolEditProposals?.[tIdx];
      ops = Array.isArray(tp?.ops) ? tp.ops : tp?.rawJson ? parseEditOps(tp.rawJson) : null;
    } else {
      const fences = extractEditFences(msg.content);
      const targetFence = fences[Number(propKey)];
      if (!targetFence) return;
      ops = parseEditOps(targetFence.rawJson);
    }
    if (!ops) return;

    this._applyingProposal = true;
    try {
      const result = await this.onApplyEdits?.(ops, msg.sourceFile || null);
      if (result === true || result?.ok === true) {
        msg.proposalStates[propKey] = "accepted";
        this.renderMessages();
        this.persistActiveChat();
      } else if (result?.error && !msg._editRetrySent && !this.isStreaming) {
        msg._editRetrySent = true;
        this.onToast?.(`${result.error} Asking Frobbly to fix it once...`, true);
        await this.send(
          `The proposed edits could not be applied: ${result.error} Please call read_open_note again and resubmit a corrected propose_edits call.`
        );
      }
    } finally {
      this._applyingProposal = false;
    }
  }
}

Object.assign(AiPanel.prototype, aiProfileMethods, aiChatMethods, aiComposerMethods);
