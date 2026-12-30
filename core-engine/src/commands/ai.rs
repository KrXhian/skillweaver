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

use super::AppState;
use crate::ai::{
    self, AiChatRequest, AiChatSession, AiChatSummary, AiListModelsRequest, AiPrefs, AiState,
    CachedModelList, ModelsCache, SaveSkillRequest, SkillEntry, WebSearchTestResult,
};
use crate::vault;
use crate::watcher::{SelfWriteKind, VaultWatcherState};
use tauri::{AppHandle, State};

#[tauri::command(async)]
pub fn get_ai_prefs() -> AiPrefs {
    ai::load_ai_prefs()
}

#[tauri::command(async)]
pub fn save_ai_prefs(mut prefs: AiPrefs) -> Result<AiPrefs, String> {
    ai::normalize_ai_prefs(&mut prefs);
    ai::save_ai_prefs(&prefs)?;
    Ok(prefs)
}

#[tauri::command]
pub fn ai_chat_stream(
    app: AppHandle,
    state: State<'_, AppState>,
    ai_state: State<'_, AiState>,
    request: AiChatRequest,
) -> Result<(), String> {
    let vault_root = state.vault_root.lock().ok().and_then(|g| g.clone());
    ai::start_chat_stream(app, &ai_state, &request, vault_root)
}

#[tauri::command]
pub fn ai_cancel_stream(ai_state: State<'_, AiState>) -> Result<(), String> {
    ai::cancel_stream(&ai_state);
    Ok(())
}

#[tauri::command]
pub fn ai_resolve_tool_approval(
    ai_state: State<'_, AiState>,
    approval_id: String,
    approved: bool,
) -> Result<(), String> {
    ai::resolve_tool_approval(&ai_state, &approval_id, approved);
    Ok(())
}

#[tauri::command(async)]
pub fn get_cached_models() -> ModelsCache {
    ai::load_models_cache()
}

#[tauri::command]
pub async fn ai_list_models(request: AiListModelsRequest) -> Result<CachedModelList, String> {
    ai::list_models(&request).await
}

#[tauri::command]
pub async fn test_web_search(
    provider: Option<String>,
    api_key: Option<String>,
    base_url: Option<String>,
    query: Option<String>,
) -> Result<WebSearchTestResult, String> {
    let mut prefs = ai::load_ai_prefs();
    if let Some(p) = provider {
        prefs.web_search_provider = p;
    }
    if let Some(k) = api_key {
        prefs.web_search_api_key = k;
    }
    if let Some(b) = base_url {
        prefs.web_search_base_url = b;
    }
    ai::normalize_ai_prefs(&mut prefs);
    ai::test_web_search_config(&prefs, query.as_deref()).await
}

#[tauri::command(async)]
pub fn ai_list_chats() -> Vec<AiChatSummary> {
    ai::list_chats()
}

#[tauri::command(async)]
pub fn ai_load_chat(chat_id: String) -> Result<AiChatSession, String> {
    ai::load_chat(&chat_id)
}

#[tauri::command(async)]
pub fn ai_save_chat(session: AiChatSession) -> Result<Vec<AiChatSummary>, String> {
    ai::save_chat(&session)
}

#[tauri::command(async)]
pub fn ai_update_chat_meta(
    chat_id: String,
    title: Option<String>,
    pinned: Option<bool>,
) -> Result<Vec<AiChatSummary>, String> {
    ai::update_chat_meta(&chat_id, title, pinned)
}

#[tauri::command(async)]
pub fn ai_delete_chat(chat_id: String) -> Result<Vec<AiChatSummary>, String> {
    ai::delete_chat(&chat_id)
}

#[tauri::command(async)]
pub fn ai_list_skills(state: State<'_, AppState>) -> Vec<SkillEntry> {
    let root = state.vault_root.lock().ok().and_then(|g| g.clone());
    ai::list_skills(root.as_deref())
}

#[tauri::command(async)]
pub fn ai_save_skill(
    state: State<'_, AppState>,
    watcher: State<'_, VaultWatcherState>,
    request: SaveSkillRequest,
) -> Result<SkillEntry, String> {
    let root = state.vault_root.lock().ok().and_then(|g| g.clone());

    if let (Some(ref r), Some(orig_id)) = (&root, request.original_id.as_deref()) {
        if orig_id.starts_with("vault:") {
            if let Some(existing) = ai::list_skills(Some(r.as_path()))
                .into_iter()
                .find(|s| s.id == orig_id)
            {
                if let Some(old_rel) = existing.rel_path {
                    watcher.record_self_write(r, &old_rel, SelfWriteKind::Delete);
                }
            }
        }
    }

    let saved = ai::save_skill(root.as_deref(), &request)?;
    if let (Some(ref r), Some(ref rel)) = (&root, &saved.rel_path) {
        watcher.record_self_write(r, "skills", SelfWriteKind::StructuralCreateOrUpdate);
        watcher.record_self_write(
            r,
            &format!("skills/{}", saved.slug),
            SelfWriteKind::StructuralCreateOrUpdate,
        );
        let kind = vault::read_note(r, rel)
            .ok()
            .map(|c| SelfWriteKind::ContentHash(vault::content_hash(&c)))
            .unwrap_or(SelfWriteKind::StructuralCreateOrUpdate);
        watcher.record_self_write(r, rel, kind);
        watcher.sync_known_vault(r);
    }

    Ok(saved)
}

#[tauri::command(async)]
pub fn ai_delete_skill(
    state: State<'_, AppState>,
    watcher: State<'_, VaultWatcherState>,
    skill_id: String,
) -> Result<Vec<SkillEntry>, String> {
    let root = state.vault_root.lock().ok().and_then(|g| g.clone());

    if let Some(ref r) = root {
        if skill_id.starts_with("vault:") {
            if let Some(existing) = ai::list_skills(Some(r.as_path()))
                .into_iter()
                .find(|s| s.id == skill_id)
            {
                if let Some(old_rel) = existing.rel_path {
                    watcher.record_self_write(r, &old_rel, SelfWriteKind::Delete);
                }
            }
        }
    }

    let removed_rel = ai::delete_skill(root.as_deref(), &skill_id)?;
    if let (Some(ref r), Some(ref rel)) = (&root, &removed_rel) {
        watcher.record_self_write(r, rel, SelfWriteKind::Delete);
        watcher.sync_known_vault(r);
    }

    Ok(ai::list_skills(root.as_deref()))
}
