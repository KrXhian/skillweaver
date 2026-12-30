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

//! AI provider configuration, model discovery, chat persistence, skills, and streaming.

mod chats;
mod http;
mod models;
pub mod open_note_tools;
mod prefs;
mod skills;
mod sse_tools;
mod stream;
mod tools;
pub(crate) mod web_search;

pub use chats::{
    chats_dir, delete_chat, delete_chat_in, list_chats, list_chats_in, load_chat, load_chat_in,
    save_chat, save_chat_in, update_chat_meta, update_chat_meta_in, AiChatSession, AiChatSummary,
    StoredChatMessage, StoredToolCall,
};
pub use http::extract_http_error_message;
pub use models::{
    build_list_models_request, canonical_cache_key, list_models, load_models_cache,
    load_models_cache_from, models_cache_path, parse_models_response, profile_cache_key,
    save_models_cache_to, AiListModelsRequest, AiModelInfo, CachedModelList, ListModelsHttpRequest,
    ModelsCache,
};
pub use open_note_tools::{
    execute_read_open_note, open_note_tool_definitions, validate_propose_edits, OpenNoteBlock,
    OpenNoteSnapshot,
};
pub use prefs::{
    ai_prefs_path, load_ai_prefs, load_ai_prefs_from, normalize_ai_prefs, save_ai_prefs,
    save_ai_prefs_to, AiPrefs, AiProviderProfile,
};
pub use skills::{
    delete_skill, delete_skill_in, format_skill_markdown, global_skills_dir, list_skills,
    list_skills_in, parse_skill_markdown, sanitize_skill_slug, save_skill, save_skill_in,
    ParsedSkillMarkdown, SaveSkillRequest, SkillEntry,
};
pub use sse_tools::SseTurnAccumulator;
pub use stream::{
    build_provider_http_request, cancel_stream, parse_sse_delta, parse_sse_finish_reason,
    resolve_tool_approval, start_chat_stream, AiChatMessage, AiChatRequest, AiState, AiStreamEvent,
    ProviderHttpRequest,
};
pub use tools::{
    build_anthropic_tools, build_gemini_tools, build_openai_tools, build_tool_output_preview,
    is_tool_unsupported_http_error, summarize_tool_args, ExecutedToolResult, PendingToolCall,
    ProviderConversation, SseTurnOutput, MAX_TOOL_CALLS_PER_ROUND, MAX_TOOL_PREVIEW_CHARS,
    MAX_TOOL_ROUNDS,
};
pub use web_search::{
    execute_fetch_url, execute_web_search, test_web_search_config, web_search_tool_definitions,
    WebSearchTestResult,
};
