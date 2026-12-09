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


import { deriveChatTitle } from "./history.js";
import { PROVIDER_PRESETS, getActiveProfile, syncActiveProfileFields } from "./models.js";

export function normalizeVaultPath(p) {
  return String(p || "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/\/+$/, "")
    .toLowerCase();
}

export function sameVaultPath(a, b) {
  const na = normalizeVaultPath(a);
  const nb = normalizeVaultPath(b);
  return Boolean(na && nb && na === nb);
}

/**
 * Vault isolation, chat persistence, and history methods for AiPanel.
 */
export const aiChatMethods = {
  async ensurePrefsLoaded() {
    if (this.prefsLoaded) return;
    try {
      const [loaded, cachedModels, chats, skills] = await Promise.all([
        this.invoke("get_ai_prefs"),
        this.invoke("get_cached_models").catch(() => ({})),
        this.invoke("ai_list_chats").catch(() => []),
        this.invoke("ai_list_skills").catch(() => []),
      ]);
      if (loaded) {
        this.prefs = syncActiveProfileFields({ ...this.prefs, ...loaded });
      } else {
        this.prefs = syncActiveProfileFields(this.prefs);
      }
      this.modelPicker.setCache(cachedModels);
      if (Array.isArray(skills)) {
        this.skills = skills;
        this.skillsLoaded = true;
      }
      if (Array.isArray(chats)) {
        this.historyDrawer.setChats(chats);
        const ctx = this.getCurrentContext?.() || {};
        this._lastSyncedVaultPath = normalizeVaultPath(ctx.vaultPath);
        if (!this.activeChatId && this.messages.length === 0 && chats.length > 0) {
          const targetChat = ctx.vaultPath
            ? chats.find((c) => sameVaultPath(c.vault_path, ctx.vaultPath))
            : chats[0];
          if (targetChat?.id) {
            await this.openChat(targetChat.id, false);
          }
        }
      }
      this.prefsLoaded = true;
      this.modelPicker.updateHeader();
      this.renderProfilesList();
      this.renderChips();

      const profiles = Array.isArray(this.prefs.profiles) ? this.prefs.profiles : [];
      const active = getActiveProfile(this.prefs);
      const preset = PROVIDER_PRESETS[active.provider] || PROVIDER_PRESETS.openai;
      if (!profiles.length || (preset.needsKey && !active.api_key?.trim())) {
        this.settingsDrawerEl.hidden = false;
        this.settingsBtn?.classList.add("active");
        this.openProfileForm(profiles.length ? active : null);
      } else if (!this.modelPicker.isProfileCacheFresh(active)) {
        this.modelPicker.fetchLiveModelsForProfile(active, true);
      }
    } catch {
      this.prefsLoaded = true;
    }
  },

  clearChat() {
    this.startNewChat();
  },

  refreshHistoryView() {
    this.historyDrawer.refresh();
  },

  async toggleHistory(forceState = null) {
    await this.historyDrawer.toggle(forceState);
  },

  async syncActiveVault(vaultPath) {
    const nextVault = normalizeVaultPath(vaultPath);
    if (!nextVault) return;
    const switchedVault = Boolean(this._lastSyncedVaultPath && this._lastSyncedVaultPath !== nextVault);
    const activeMismatch = Boolean(
      this.activeChatVaultPath && !sameVaultPath(this.activeChatVaultPath, nextVault)
    );
    this._lastSyncedVaultPath = nextVault;
    if (!switchedVault && !activeMismatch) return;

    let chats = Array.isArray(this.historyDrawer?.chats) ? this.historyDrawer.chats : [];
    try {
      const fresh = await this.invoke("ai_list_chats");
      if (Array.isArray(fresh)) {
        chats = fresh;
        this.historyDrawer.setChats(chats);
      }
    } catch {
      // Keep cached chat list on error
    }

    const match = chats.find((c) => sameVaultPath(c.vault_path, nextVault));
    if (match?.id) {
      await this.openChat(match.id, false);
    } else {
      this.startNewChat();
    }
  },

  startNewChat() {
    this.cancelPendingStreamRender();
    if (this.isStreaming) this.cancel();
    this.activeChatId = null;
    this.activeChatTitle = "";
    this.activeChatPinned = false;
    this.activeChatCreatedAt = 0;
    this.activeChatVaultPath = "";
    this.activeChatVaultName = "";
    this._lastSyncedVaultPath = "";
    this.messages = [];
    this.pinnedAttachments = [];
    this.pinnedSkillIds = [];
    this.turnRail.hidePreview();
    if (this.historyDrawer.isDrawerOpen()) this.historyDrawer.toggle(false);
    this.renderChips();
    this.skillsDrawer.refresh();
    this.renderMessages();
    if (this.openState) this.inputEl?.focus();
  },

  async openChat(chatId, closeDrawer = true) {
    if (!chatId) return;
    this.cancelPendingStreamRender();
    if (this.isStreaming) await this.cancel();
    try {
      const session = await this.invoke("ai_load_chat", { chatId });
      this.activeChatId = session.id;
      this.activeChatTitle = session.title || "Conversation";
      this.activeChatPinned = Boolean(session.pinned);
      this.activeChatCreatedAt = session.created_at || Math.floor(Date.now() / 1000);
      this.activeChatVaultPath = session.vault_path || "";
      this.activeChatVaultName = session.vault_name || "";
      this.pinnedSkillIds = Array.isArray(session.pinned_skills)
        ? session.pinned_skills.filter((id) => typeof id === "string" && id.trim())
        : [];
      if (this.skillsLoaded) {
        const validIds = new Set(this.skills.map((s) => s.id));
        this.pinnedSkillIds = this.pinnedSkillIds.filter((id) => validIds.has(id));
      }
      this.messages = (session.messages || []).map((m) => {
        const proposalStates = {};
        if (m.proposal_states && typeof m.proposal_states === "object") {
          for (const [k, v] of Object.entries(m.proposal_states)) {
            proposalStates[k] = v;
          }
        }
        const toolCalls = Array.isArray(m.tool_calls)
          ? m.tool_calls.map((tc) => ({
              id: tc.id || "",
              name: tc.name || "tool",
              args: tc.args || "",
              status: tc.ok === false ? "error" : "done",
              toolStatus: tc.status || (tc.ok === false ? "error" : "ok"),
              durationMs: tc.duration_ms ?? null,
              error: tc.error || null,
              outputPreview: tc.output_preview || null,
            }))
          : [];
        return {
          id: m.id,
          role: m.role,
          content: m.content || "",
          createdAt: m.created_at || 0,
          ...(m.error ? { error: m.error } : {}),
          ...(m.source_file ? { sourceFile: m.source_file } : {}),
          ...(m.finish_reason ? { finishReason: m.finish_reason } : {}),
          ...(Array.isArray(m.evidence_paths) && m.evidence_paths.length
            ? { evidencePaths: m.evidence_paths }
            : {}),
          ...(toolCalls.length ? { toolCalls, _toolsCollapsed: true } : {}),
          proposalStates,
        };
      });
      this.pinnedAttachments = [];
      this.turnRail.hidePreview();
      if (closeDrawer && this.historyDrawer.isDrawerOpen()) this.historyDrawer.toggle(false);
      this.renderChips();
      this.skillsDrawer.refresh();
      this.renderMessages(true);
      this.historyDrawer.refresh();
    } catch (err) {
      this.onToast?.(`Failed to load conversation: ${err}`, true);
    }
  },

  async persistActiveChat() {
    if (!this.messages.length) return;
    const nowSec = Math.floor(Date.now() / 1000);
    if (!this.activeChatId) {
      const rand = Math.random().toString(36).slice(2, 7);
      this.activeChatId = `chat-${Date.now().toString(36)}-${rand}`;
      this.activeChatCreatedAt = nowSec;
      const firstUser = this.messages.find((m) => m.role === "user");
      this.activeChatTitle = deriveChatTitle(firstUser?.content || "");
      const ctx = this.getCurrentContext?.() || {};
      this.activeChatVaultPath = ctx.vaultPath || "";
      this.activeChatVaultName = ctx.vaultName || "";
    }

    const session = {
      id: this.activeChatId,
      title: this.activeChatTitle || "New Conversation",
      vault_path: this.activeChatVaultPath || "",
      vault_name: this.activeChatVaultName || "",
      pinned: Boolean(this.activeChatPinned),
      created_at: this.activeChatCreatedAt || nowSec,
      updated_at: nowSec,
      pinned_skills: this.pinnedSkillIds.slice(),
      messages: this.messages.map((m) => {
        const proposal_states = {};
        for (const [k, v] of Object.entries(m.proposalStates || {})) {
          proposal_states[String(k)] = String(v);
        }
        const createdAtSec = m.createdAt
          ? m.createdAt > 1e12
            ? Math.floor(m.createdAt / 1000)
            : Math.floor(m.createdAt)
          : nowSec;
        return {
          id: m.id,
          role: m.role,
          content: m.content || "",
          created_at: createdAtSec,
          error: m.error || null,
          proposal_states,
          source_file: m.sourceFile || null,
          finish_reason: m.finishReason || null,
          evidence_paths: Array.isArray(m.evidencePaths) ? m.evidencePaths : [],
          tool_calls: Array.isArray(m.toolCalls)
            ? m.toolCalls.map((tc) => ({
                id: String(tc.id || ""),
                name: String(tc.name || "tool"),
                args: String(tc.args || ""),
                ok: tc.status !== "error",
                status: String(tc.toolStatus || (tc.status === "error" ? "error" : "ok")),
                duration_ms:
                  tc.durationMs !== null && tc.durationMs !== undefined
                    ? Number(tc.durationMs)
                    : null,
                error: tc.error || null,
                output_preview: tc.outputPreview || null,
              }))
            : [],
        };
      }),
    };

    try {
      const updated = await this.invoke("ai_save_chat", { session });
      if (Array.isArray(updated)) {
        this.historyDrawer.setChats(updated);
        this.historyDrawer.refresh();
      }
    } catch (err) {
      console.error("Failed to persist chat:", err);
    }
  },
};
