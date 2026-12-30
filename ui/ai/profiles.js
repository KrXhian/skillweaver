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
import {
  PROVIDER_PRESETS,
  createProfileId,
  defaultProfileLabel,
  getActiveProfile,
  getProviderModelPlaceholder,
  maskApiKey,
  syncActiveProfileFields,
} from "./models.js";

/**
 * Profile management and settings drawer methods for AiPanel.
 */
export const aiProfileMethods = {
  syncKeyVisibilityButton(inputEl, btnEl, label = "API key") {
    if (!btnEl || !inputEl) return;
    const visible = inputEl.type !== "password";
    btnEl.textContent = visible ? "Hide" : "Show";
    const action = visible ? `Hide ${label}` : `Show ${label}`;
    btnEl.title = action;
    btnEl.setAttribute("aria-label", action);
    btnEl.setAttribute("aria-pressed", String(visible));
  },

  syncProfileFormVisibility() {
    if (!this.profileFormEl) return;
    this.profileFormEl.hidden = !this.profileFormOpen;
    if (this.cancelProfileBtn) {
      const hasProfiles = Array.isArray(this.prefs.profiles) && this.prefs.profiles.length > 0;
      this.cancelProfileBtn.hidden = !hasProfiles;
    }
  },

  syncSettingsInputs(profileOverride = null) {
    const target = profileOverride || getActiveProfile(this.prefs);
    const provider = target.provider || "openai";
    const preset = PROVIDER_PRESETS[provider] || PROVIDER_PRESETS.openai;
    if (this.profileNameInput) {
      this.profileNameInput.value = profileOverride ? target.name || "" : "";
    }
    this.providerSelect.value = provider;
    this.apiKeyInput.value = target.api_key || "";
    this.apiKeyInput.type = "password";
    this.syncKeyVisibilityButton?.(this.apiKeyInput, this.toggleKeyVisBtn, "API key");
    this.baseUrlInput.value = target.base_url || preset.baseUrl;
    this.modelInput.value = target.model || "";
    this.modelInput.placeholder = getProviderModelPlaceholder(provider);
    this.modelPicker.updateHeader();
  },

  renderProfilesList() {
    if (!this.profilesListEl) return;
    const profiles = Array.isArray(this.prefs.profiles) ? this.prefs.profiles : [];
    const active = getActiveProfile(this.prefs);

    if (!profiles.length) {
      this.profilesListEl.innerHTML = `<div class="ai-profiles-empty">Frobbly is your AI writing helper. Connect an AI account to start chatting.<div style="margin-top:8px;"><button id="ai-intro-setup-btn" class="primary-btn" type="button">Set up Frobbly</button></div></div>`;
      this.profilesListEl.querySelector("#ai-intro-setup-btn")?.addEventListener("click", () => {
        this.openProfileForm(null);
      });
      return;
    }

    this.profilesListEl.innerHTML = profiles
      .map((p) => {
        const isActive = p.id === active.id;
        const preset = PROVIDER_PRESETS[p.provider] || PROVIDER_PRESETS.openai;
        const providerShort = preset.short || preset.label;
        const masked = maskApiKey(p.api_key);
        const keyPart = masked || (preset.needsKey ? "No key" : "Local");
        const modelPart = (p.model || "").trim() || "No model";
        return `
          <div class="ai-profile-row${isActive ? " active" : ""}" data-profile-row="${escapeHtml(
            p.id
          )}" role="button" tabindex="0" title="Click to switch to ${escapeHtml(p.name)}">
            <span class="ai-profile-dot" aria-hidden="true"></span>
            <span class="ai-profile-info">
              <span class="ai-profile-name">${escapeHtml(p.name)}</span>
              <span class="ai-profile-meta">${escapeHtml(providerShort)} &middot; ${escapeHtml(
                keyPart
              )} &middot; ${escapeHtml(modelPart)}</span>
            </span>
            <span class="ai-profile-actions">
              <button class="ai-profile-act-btn" data-edit-profile="${escapeHtml(
                p.id
              )}" type="button" title="Edit key">Edit</button>
              <button class="ai-profile-act-btn danger" data-del-profile="${escapeHtml(
                p.id
              )}" type="button" title="Delete key">&times;</button>
            </span>
          </div>
        `;
      })
      .join("");

    this.profilesListEl.querySelectorAll("[data-profile-row]").forEach((row) => {
      const pid = row.dataset.profileRow;
      row.addEventListener("click", (e) => {
        if (e.target.closest(".ai-profile-actions")) return;
        this.activateProfile(pid);
      });
      row.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          this.activateProfile(pid);
        }
      });
    });

    this.profilesListEl.querySelectorAll("[data-edit-profile]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const found = profiles.find((p) => p.id === btn.dataset.editProfile);
        if (found) this.openProfileForm(found);
      });
    });

    this.profilesListEl.querySelectorAll("[data-del-profile]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        this.deleteProfile(btn.dataset.delProfile);
      });
    });
  },

  generateDefaultProfileName(provider) {
    const base = defaultProfileLabel(provider);
    const profiles = Array.isArray(this.prefs.profiles) ? this.prefs.profiles : [];
    const existingCount = profiles.filter((p) => p.provider === provider).length;
    if (existingCount === 0) return base;
    return `${base} ${existingCount + 1}`;
  },

  openProfileForm(profile = null) {
    this.profileFormOpen = true;
    this.editingProfileId = profile?.id || null;
    if (profile) {
      this.syncSettingsInputs(profile);
    } else {
      const provider = "openai";
      if (this.profileNameInput) this.profileNameInput.value = "";
      this.providerSelect.value = provider;
      this.apiKeyInput.value = "";
      this.apiKeyInput.type = "password";
      this.syncKeyVisibilityButton?.(this.apiKeyInput, this.toggleKeyVisBtn, "API key");
      this.baseUrlInput.value = PROVIDER_PRESETS[provider].baseUrl;
      this.modelInput.value = "";
      this.modelInput.placeholder = getProviderModelPlaceholder(provider);
    }
    this.syncProfileFormVisibility();
    this.profileNameInput?.focus();
  },

  async activateProfile(profileId) {
    const profiles = Array.isArray(this.prefs.profiles) ? this.prefs.profiles : [];
    const target = profiles.find((p) => p.id === profileId);
    if (!target) return;

    const nextPrefs = syncActiveProfileFields({
      ...this.prefs,
      active_profile_id: target.id,
      profiles,
    });
    try {
      const saved = await this.invoke("save_ai_prefs", { prefs: nextPrefs });
      this.prefs = saved;
      this.modelPicker.updateHeader();
      this.renderProfilesList();
      const preset = PROVIDER_PRESETS[target.provider] || PROVIDER_PRESETS.openai;
      if (
        !this.modelPicker.isProfileCacheFresh(target) &&
        (!preset.needsKey || target.api_key?.trim())
      ) {
        this.modelPicker.fetchLiveModelsForProfile(target, true);
      }
      this.onToast?.(
        `Switched to ${target.name}${target.model ? ` · ${target.model}` : ""}`
      );
    } catch (err) {
      this.onToast?.(`Failed to switch API key: ${err}`, true);
    }
  },

  async deleteProfile(profileId) {
    const profiles = Array.isArray(this.prefs.profiles) ? this.prefs.profiles : [];
    const target = profiles.find((p) => p.id === profileId);
    if (!target) return;

    const remaining = profiles.filter((p) => p.id !== profileId);
    let nextActive = this.prefs.active_profile_id;
    if (nextActive === profileId) {
      nextActive = remaining[0]?.id || null;
    }

    const nextPrefs = syncActiveProfileFields({
      ...this.prefs,
      active_profile_id: nextActive,
      profiles: remaining,
    });
    try {
      const saved = await this.invoke("save_ai_prefs", { prefs: nextPrefs });
      this.prefs = saved;
      if (this.editingProfileId === profileId) {
        this.editingProfileId = null;
        this.profileFormOpen = false;
      }
      if (!remaining.length) {
        this.openProfileForm(null);
      } else {
        this.syncProfileFormVisibility();
      }
      this.renderProfilesList();
      this.modelPicker.updateHeader();
      this.onToast?.(`Removed "${target.name}"`);
    } catch (err) {
      this.onToast?.(`Failed to delete API key: ${err}`, true);
    }
  },

  toggleSettings(forceState = null) {
    const nextHidden = forceState === null ? !this.settingsDrawerEl.hidden : !forceState;
    if (!nextHidden && this.historyDrawer.isDrawerOpen()) {
      this.historyDrawer.toggle(false);
    }
    if (!nextHidden && this.skillsDrawer.isDrawerOpen()) {
      this.skillsDrawer.toggle(false);
    }
    this.settingsDrawerEl.hidden = nextHidden;
    this.settingsBtn?.classList.toggle("active", !nextHidden);
    if (!nextHidden) {
      this.renderProfilesList();
      this.syncWebSearchSettingsUi();
      this.syncProfileFormVisibility();
    }
  },

  syncWebSearchFieldsVisibility() {
    const provider = (this.webSearchProviderSelect?.value || "duckduckgo").toLowerCase();
    const needsKey = provider === "tavily" || provider === "brave" || provider === "exa";
    const needsUrl = provider === "searxng";
    if (this.webSearchKeyField) this.webSearchKeyField.hidden = !needsKey;
    if (this.webSearchUrlField) this.webSearchUrlField.hidden = !needsUrl;
  },

  syncWebSearchSettingsUi() {
    if (!this.webSearchProviderSelect) return;
    this.webSearchProviderSelect.value = this.prefs.web_search_provider || "duckduckgo";
    if (this.webSearchApiKeyInput) {
      this.webSearchApiKeyInput.value = this.prefs.web_search_api_key || "";
      this.webSearchApiKeyInput.type = "password";
      this.syncKeyVisibilityButton?.(
        this.webSearchApiKeyInput,
        this.toggleWebSearchKeyBtn,
        "search API key"
      );
    }
    if (this.webSearchBaseUrlInput) {
      this.webSearchBaseUrlInput.value = this.prefs.web_search_base_url || "";
    }
    this.syncWebSearchFieldsVisibility();
    this.setWebSearchStatus("", false);
  },

  setWebSearchStatus(message, isError = false) {
    if (!this.webSearchStatusEl) return;
    const text = String(message || "").trim();
    if (!text) {
      this.webSearchStatusEl.hidden = true;
      this.webSearchStatusEl.textContent = "";
      this.webSearchStatusEl.classList.remove("is-error");
      return;
    }
    this.webSearchStatusEl.hidden = false;
    this.webSearchStatusEl.textContent = text;
    this.webSearchStatusEl.classList.toggle("is-error", Boolean(isError));
  },

  async saveWebSearchSettings() {
    const web_search_provider = (this.webSearchProviderSelect?.value || "duckduckgo").trim();
    const web_search_api_key = (this.webSearchApiKeyInput?.value || "").trim();
    const web_search_base_url = (this.webSearchBaseUrlInput?.value || "").trim();

    const nextPrefs = {
      ...this.prefs,
      web_search_provider,
      web_search_api_key,
      web_search_base_url,
    };

    try {
      const saved = await this.invoke("save_ai_prefs", { prefs: nextPrefs });
      this.prefs = syncActiveProfileFields(saved);
      this.syncWebSearchSettingsUi();
      const label =
        this.webSearchProviderSelect?.selectedOptions?.[0]?.textContent || web_search_provider;
      this.setWebSearchStatus(`Saved web search backend (${label}).`, false);
      this.onToast?.(`Saved Web Search (${label})`);
    } catch (err) {
      const msg = `Failed to save web search settings: ${err}`;
      this.setWebSearchStatus(msg, true);
      this.onToast?.(msg, true);
    }
  },

  async testWebSearchSettings() {
    const provider = (this.webSearchProviderSelect?.value || "duckduckgo").trim();
    const apiKey = (this.webSearchApiKeyInput?.value || "").trim();
    const baseUrl = (this.webSearchBaseUrlInput?.value || "").trim();

    if (this.testWebSearchBtn) {
      this.testWebSearchBtn.disabled = true;
    }
    this.setWebSearchStatus("Testing web search...", false);
    try {
      const res = await this.invoke("test_web_search", {
        provider,
        apiKey,
        baseUrl,
        query: "Skillweaver markdown",
      });
      const sample = res?.sample_title ? ` - Top: ${res.sample_title}` : "";
      this.setWebSearchStatus(`${res?.message || "Web search OK"}${sample}`, !res?.ok);
    } catch (err) {
      this.setWebSearchStatus(String(err || "Web search test failed"), true);
    } finally {
      if (this.testWebSearchBtn) {
        this.testWebSearchBtn.disabled = false;
      }
    }
  },

  async saveSettings() {
    const provider = this.providerSelect.value;
    const api_key = this.apiKeyInput.value.trim();
    const base_url =
      this.baseUrlInput.value.trim() || PROVIDER_PRESETS[provider]?.baseUrl || "";
    const rawName = (this.profileNameInput?.value || "").trim();
    let model = this.modelInput.value.trim();

    if (!model && (api_key || provider === "ollama")) {
      let best = this.modelPicker.getBestCachedModel(
        provider,
        base_url,
        this.editingProfileId
      );
      if (!best) {
        const fetched = await this.modelPicker.fetchLiveModels(provider, true);
        best = fetched?.models?.find((m) => !m.is_snapshot) || fetched?.models?.[0] || null;
      }
      if (best?.id) {
        model = best.id;
        this.modelInput.value = model;
      }
    }

    if (!model) {
      this.modelInput.focus();
      this.onToast?.("Pick or type a model name first", true);
      return;
    }

    const existingProfiles = Array.isArray(this.prefs.profiles)
      ? this.prefs.profiles.map((p) => ({ ...p }))
      : [];
    const editIdx = this.editingProfileId
      ? existingProfiles.findIndex((p) => p.id === this.editingProfileId)
      : -1;
    const profileId = editIdx !== -1 ? existingProfiles[editIdx].id : createProfileId();
    const name = rawName || this.generateDefaultProfileName(provider);
    const profileObj = {
      id: profileId,
      name,
      provider,
      api_key,
      base_url,
      model,
    };

    if (editIdx !== -1) {
      existingProfiles[editIdx] = profileObj;
    } else {
      existingProfiles.push(profileObj);
    }

    const nextPrefs = syncActiveProfileFields({
      ...this.prefs,
      active_profile_id: profileId,
      profiles: existingProfiles,
    });

    try {
      const saved = await this.invoke("save_ai_prefs", { prefs: nextPrefs });
      this.prefs = saved;
      this.profileFormOpen = false;
      this.editingProfileId = null;
      this.syncProfileFormVisibility();
      this.renderProfilesList();
      this.modelPicker.updateHeader();
      this.onToast?.(`Saved "${name}"`);
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("skillweaver:ai-prefs-changed"));
      }

      const savedProfile =
        (saved.profiles || []).find((p) => p.id === profileId) || profileObj;
      const preset = PROVIDER_PRESETS[provider] || PROVIDER_PRESETS.openai;
      if (
        (!preset.needsKey || api_key) &&
        !this.modelPicker.isProfileCacheFresh(savedProfile)
      ) {
        this.modelPicker.fetchLiveModelsForProfile(savedProfile, true);
      }
    } catch (err) {
      this.onToast?.(`Failed to save AI key: ${err}`, true);
    }
  },
};
