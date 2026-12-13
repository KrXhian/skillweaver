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
import { deriveChatTitle } from "./history.js";
import { PROVIDER_PRESETS, getActiveProfile, syncActiveProfileFields } from "./models.js";

const LAST_CHAT_BY_VAULT_STORAGE_KEY = "skillweaver.ai.lastChatByVault";

export function normalizeVaultPath(p) {
  let s = String(p || "")
    .trim()
    .replace(/\\/g, "/");
  if (/^\/\/\?\/unc\//i.test(s)) {
    s = `//${s.slice(8)}`;
  } else if (s.startsWith("//?/")) {
    s = s.slice(4);
  }
  return s.replace(/\/+$/, "").toLowerCase();
}

export function sameVaultPath(a, b) {
  const na = normalizeVaultPath(a);
  const nb = normalizeVaultPath(b);
  return Boolean(na && nb && na === nb);
}

function vaultFolderLabel(vaultPath, fallback = "another vault") {
  const norm = normalizeVaultPath(vaultPath);
  if (!norm) return fallback;
  const parts = norm.split("/").filter(Boolean);
  return parts[parts.length - 1] || vaultPath || fallback;
}

export function getCrossVaultChatInfo(
  activeChatVaultPath,
  activeChatVaultName,
  currentVaultPath,
  currentVaultName = ""
) {
  const ownerNorm = normalizeVaultPath(activeChatVaultPath);
  const currentNorm = normalizeVaultPath(currentVaultPath);
  if (!ownerNorm || !currentNorm || ownerNorm === currentNorm) {
    return null;
  }
  return {
    isForeign: true,
    ownerPath: activeChatVaultPath,
    ownerName: String(activeChatVaultName || "").trim() || vaultFolderLabel(activeChatVaultPath),
    currentPath: currentVaultPath,
    currentName: String(currentVaultName || "").trim() || vaultFolderLabel(currentVaultPath, "current vault"),
  };
}

export function pickStartupChatForVault(chats, vaultPath, lastChatId = null) {
  if (!Array.isArray(chats) || !chats.length) return null;
  const vaultChats = vaultPath
    ? chats.filter((c) => sameVaultPath(c?.vault_path, vaultPath))
    : chats.slice();
  if (!vaultChats.length) return null;

  if (lastChatId) {
    const remembered = vaultChats.find((c) => c?.id === lastChatId);
    if (remembered) return remembered;
  }

  let best = vaultChats[0];
  let bestUpdated = Number(best?.updated_at) || 0;
  let bestCreated = Number(best?.created_at) || 0;
  for (let i = 1; i < vaultChats.length; i++) {
    const c = vaultChats[i];
    const updated = Number(c?.updated_at) || 0;
    const created = Number(c?.created_at) || 0;
    if (updated > bestUpdated || (updated === bestUpdated && created > bestCreated)) {
      best = c;
      bestUpdated = updated;
      bestCreated = created;
    }
  }
  return best || null;
}

/**
 * Vault isolation, chat persistence, and history methods for AiPanel.
 */
export const aiChatMethods = {
  getLastChatIdForVault(vaultPath) {
    const key = normalizeVaultPath(vaultPath);
    if (!key) return null;
    try {
      const raw = localStorage.getItem(LAST_CHAT_BY_VAULT_STORAGE_KEY);
      if (!raw) return null;
      const map = JSON.parse(raw);
      const id = map && typeof map === "object" ? map[key] : null;
      return typeof id === "string" && id.trim() ? id : null;
    } catch {
      return null;
    }
  },

  setLastChatIdForVault(vaultPath, chatId) {
    const key = normalizeVaultPath(vaultPath);
    if (!key) return;
    try {
      const raw = localStorage.getItem(LAST_CHAT_BY_VAULT_STORAGE_KEY);
      const map = raw ? JSON.parse(raw) : {};
      const next = map && typeof map === "object" ? { ...map } : {};
      if (typeof chatId === "string" && chatId.trim()) {
        next[key] = chatId;
      } else {
        delete next[key];
      }
      localStorage.setItem(LAST_CHAT_BY_VAULT_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Ignore storage access errors
    }
  },

  async ensurePrefsLoaded() {
    if (this.prefsLoaded) return;
    if (this._prefsLoadPromise) return this._prefsLoadPromise;
    this._prefsLoadPromise = (async () => {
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
          if (
            !this.activeChatId &&
            this.messages.length === 0 &&
            !this._intentionalNewChat &&
            chats.length > 0
          ) {
            const targetChat = pickStartupChatForVault(
              chats,
              ctx.vaultPath,
              this.getLastChatIdForVault(ctx.vaultPath)
            );
            if (targetChat?.id) {
              await this.openChat(targetChat.id, false);
            }
          }
        }
        this.prefsLoaded = true;
        this.modelPicker.updateHeader();
        this.renderProfilesList();
        this.syncWebSearchSettingsUi?.();
        this.renderVaultOwnershipBanner();
        this.renderChips();
        if (typeof window !== "undefined") {
          window.dispatchEvent(new CustomEvent("skillweaver:ai-prefs-changed"));
        }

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
      } finally {
        this._prefsLoadPromise = null;
      }
    })();
    return this._prefsLoadPromise;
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
    if (this._prefsLoadPromise) {
      await this._prefsLoadPromise;
    }
    const nextVault = normalizeVaultPath(vaultPath);
    if (!nextVault) return;
    const switchedVault = Boolean(this._lastSyncedVaultPath && this._lastSyncedVaultPath !== nextVault);
    const activeMismatch = Boolean(
      this.activeChatVaultPath && !sameVaultPath(this.activeChatVaultPath, nextVault)
    );
    const needsInitialLoad =
      !this.activeChatId && this.messages.length === 0 && !this._intentionalNewChat;
    this._lastSyncedVaultPath = nextVault;
    if (switchedVault) {
      this._intentionalNewChat = false;
    }
    if (!switchedVault && !activeMismatch && !needsInitialLoad) return;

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

    const match = pickStartupChatForVault(chats, nextVault, this.getLastChatIdForVault(nextVault));
    if (match?.id) {
      await this.openChat(match.id, false);
    } else if (switchedVault || activeMismatch) {
      this.startNewChat({ intentional: false });
    } else {
      this.renderVaultOwnershipBanner();
    }
  },

  renderVaultOwnershipBanner() {
    if (!this.vaultBannerEl) return;
    if (!this.activeChatId && !this.messages.length) {
      this.vaultBannerEl.hidden = true;
      this.vaultBannerEl.innerHTML = "";
      return;
    }
    const ctx = this.getCurrentContext?.() || {};
    const info = getCrossVaultChatInfo(
      this.activeChatVaultPath,
      this.activeChatVaultName,
      ctx.vaultPath,
      ctx.vaultName
    );
    if (!info) {
      this.vaultBannerEl.hidden = true;
      this.vaultBannerEl.innerHTML = "";
      return;
    }
    this.vaultBannerEl.hidden = false;
    this.vaultBannerEl.innerHTML = `
      <span class="ai-vault-banner-text" title="Saved in ${escapeHtml(info.ownerPath)}">
        From <strong>${escapeHtml(info.ownerName)}</strong> (auto-restores there)
      </span>
      <button type="button" class="ai-vault-banner-btn" data-new-current-chat="1" title="Start a conversation saved in ${escapeHtml(info.currentName)}">
        New Conversation
      </button>
    `;
    this.vaultBannerEl.querySelector("[data-new-current-chat]")?.addEventListener("click", () => {
      this.startNewChat({ intentional: true });
    });
  },

  startNewChat({ intentional = true } = {}) {
    this.cancelPendingStreamRender();
    if (this.isStreaming) this.cancel();
    this.activeChatId = null;
    this.activeChatTitle = "";
    this.activeChatPinned = false;
    this.activeChatCreatedAt = 0;
    this.activeChatVaultPath = "";
    this.activeChatVaultName = "";
    this._lastSyncedVaultPath = normalizeVaultPath(this.getCurrentContext?.()?.vaultPath || "");
    this._intentionalNewChat = Boolean(intentional);
    this.messages = [];
    this.pinnedAttachments = [];
    this.pinnedSkillIds = [];
    this.turnRail.hidePreview();
    if (this.historyDrawer.isDrawerOpen()) this.historyDrawer.toggle(false);
    this.renderVaultOwnershipBanner();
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
      this._intentionalNewChat = false;
      this.activeChatId = session.id;
      this.activeChatTitle = session.title || "Conversation";
      this.activeChatPinned = Boolean(session.pinned);
      this.activeChatCreatedAt = session.created_at || Math.floor(Date.now() / 1000);
      this.activeChatVaultPath = session.vault_path || "";
      this.activeChatVaultName = session.vault_name || "";
      const resolvedVault = this.activeChatVaultPath || this.getCurrentContext?.()?.vaultPath || "";
      const activeWorkspaceVault = this.getCurrentContext?.()?.vaultPath || resolvedVault;
      this._lastSyncedVaultPath = normalizeVaultPath(activeWorkspaceVault);
      this.setLastChatIdForVault(resolvedVault, this.activeChatId);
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
      this.renderVaultOwnershipBanner();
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
    this._intentionalNewChat = false;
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
    this.setLastChatIdForVault(
      this.activeChatVaultPath || this.getCurrentContext?.()?.vaultPath || "",
      this.activeChatId
    );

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
      this.renderVaultOwnershipBanner();
    } catch (err) {
      console.error("Failed to persist chat:", err);
    }
  },
};
