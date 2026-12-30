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

//! Multi-provider tool schemas, SSE tool-call accumulators, and bounded agent loop.

use serde_json::{json, Value};
use std::collections::HashSet;
use std::future::Future;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use super::prefs::AiPrefs;
use super::stream::{AiChatMessage, AiChatRequest, AiStreamEvent, ProviderHttpRequest};
use super::web_search::web_search_tool_definitions;
use crate::mcp::read_only_tool_definitions;

/// Maximum number of tool-execution rounds per user turn before forcing final synthesis.
pub const MAX_TOOL_ROUNDS: usize = 10;

/// Maximum number of parallel tool calls executed within a single round.
pub const MAX_TOOL_CALLS_PER_ROUND: usize = 12;

/// Maximum character length kept in `output_preview` telemetry and persisted chat history.
pub const MAX_TOOL_PREVIEW_CHARS: usize = 2400;

/// Maximum number of grounded file paths carried into citation verification.
pub const MAX_EVIDENCE_PATHS: usize = 200;

#[derive(Debug, Clone, PartialEq)]
pub struct PendingToolCall {
    pub id: String,
    pub name: String,
    pub args: Value,
    pub args_parse_error: Option<String>,
    pub thought_signature: Option<String>,
    pub gemini_has_id: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ExecutedToolResult {
    pub id: String,
    pub name: String,
    pub content: String,
    pub is_error: bool,
    pub duration_ms: u64,
    pub gemini_has_id: bool,
}

#[derive(Debug, Clone, Default)]
pub struct SseTurnOutput {
    pub text: String,
    pub finish_reason: Option<String>,
    pub tool_calls: Vec<PendingToolCall>,
    pub gemini_model_parts: Vec<Value>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum RoundHttpError {
    HttpStatus {
        status: u16,
        raw_body: String,
        display_message: String,
    },
    Transport(String),
}

/// Maps provider stop tokens onto the small set the UI and recovery logic understand.
pub(crate) fn normalize_finish_reason(reason: Option<String>) -> Option<String> {
    reason.map(|raw| match raw.as_str() {
        "length" | "max_tokens" | "MAX_TOKENS" => "length".to_string(),
        "STOP" => "stop".to_string(),
        _ => raw,
    })
}

fn anthropic_max_tokens(model: &str) -> u32 {
    let lower = model.trim().to_ascii_lowercase();
    if lower.starts_with("claude-3-")
        && !lower.starts_with("claude-3-5")
        && !lower.starts_with("claude-3-7")
    {
        4096
    } else {
        8192
    }
}

fn coalesce_consecutive_roles(messages: &[AiChatMessage]) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = Vec::with_capacity(messages.len());
    for m in messages {
        if m.content.trim().is_empty() {
            continue;
        }
        let role = if m.role == "assistant" {
            "assistant".to_string()
        } else {
            "user".to_string()
        };
        if let Some(last) = out.last_mut() {
            if last.0 == role {
                last.1.push_str("\n\n");
                last.1.push_str(&m.content);
                continue;
            }
        }
        out.push((role, m.content.clone()));
    }
    out
}

/// Strips JSON Schema keywords rejected by Gemini `v1beta` `functionDeclarations` (notably `additionalProperties`).
fn sanitize_schema_for_gemini(schema: &Value) -> Value {
    match schema {
        Value::Object(map) => {
            let mut out = serde_json::Map::new();
            for (k, v) in map {
                if k == "additionalProperties" || k == "$schema" {
                    continue;
                }
                out.insert(k.clone(), sanitize_schema_for_gemini(v));
            }
            Value::Object(out)
        }
        Value::Array(arr) => Value::Array(arr.iter().map(sanitize_schema_for_gemini).collect()),
        other => other.clone(),
    }
}

/// Combines active read-only Vault Tools, opt-in Web Search tools, and in-app open-note tools.
pub fn active_tool_definitions_with_open_note(
    include_vault_tools: bool,
    include_web_search: bool,
    include_open_note: bool,
) -> Vec<Value> {
    let mut defs = Vec::new();
    if include_vault_tools {
        defs.extend(read_only_tool_definitions());
    }
    if include_open_note {
        defs.extend(super::open_note_tools::open_note_tool_definitions());
    }
    if include_web_search {
        defs.extend(web_search_tool_definitions());
    }
    defs
}

/// Builds Google Gemini `tools: [{ functionDeclarations }]` payload for enabled tools.
pub fn build_gemini_tools_with_open_note(
    include_vault_tools: bool,
    include_web_search: bool,
    include_open_note: bool,
) -> Value {
    let declarations: Vec<Value> = active_tool_definitions_with_open_note(
        include_vault_tools,
        include_web_search,
        include_open_note,
    )
    .into_iter()
    .map(|def| {
        let name = def.get("name").cloned().unwrap_or(Value::Null);
        let description = def.get("description").cloned().unwrap_or(Value::Null);
        let parameters = def
            .get("inputSchema")
            .map(sanitize_schema_for_gemini)
            .unwrap_or_else(|| json!({ "type": "object", "properties": {} }));
        json!({
            "name": name,
            "description": description,
            "parameters": parameters,
        })
    })
    .collect();
    json!([{ "functionDeclarations": declarations }])
}

/// Builds Google Gemini `tools: [{ functionDeclarations }]` payload for enabled tools.
pub fn build_gemini_tools(include_vault_tools: bool, include_web_search: bool) -> Value {
    build_gemini_tools_with_open_note(include_vault_tools, include_web_search, false)
}

/// Builds OpenAI / OpenRouter / Ollama / Custom `tools` array for enabled tools.
pub fn build_openai_tools_with_open_note(
    include_vault_tools: bool,
    include_web_search: bool,
    include_open_note: bool,
) -> Value {
    let tools: Vec<Value> = active_tool_definitions_with_open_note(
        include_vault_tools,
        include_web_search,
        include_open_note,
    )
    .into_iter()
    .map(|def| {
        let name = def.get("name").cloned().unwrap_or(Value::Null);
        let description = def.get("description").cloned().unwrap_or(Value::Null);
        let parameters = def
            .get("inputSchema")
            .cloned()
            .unwrap_or_else(|| json!({ "type": "object", "properties": {} }));
        json!({
            "type": "function",
            "function": {
                "name": name,
                "description": description,
                "parameters": parameters,
            }
        })
    })
    .collect();
    Value::Array(tools)
}

/// Builds OpenAI / OpenRouter / Ollama / Custom `tools` array for enabled tools.
pub fn build_openai_tools(include_vault_tools: bool, include_web_search: bool) -> Value {
    build_openai_tools_with_open_note(include_vault_tools, include_web_search, false)
}

/// Builds Anthropic Claude `tools` array for enabled tools.
pub fn build_anthropic_tools_with_open_note(
    include_vault_tools: bool,
    include_web_search: bool,
    include_open_note: bool,
) -> Value {
    let tools: Vec<Value> = active_tool_definitions_with_open_note(
        include_vault_tools,
        include_web_search,
        include_open_note,
    )
    .into_iter()
    .map(|def| {
        let name = def.get("name").cloned().unwrap_or(Value::Null);
        let description = def.get("description").cloned().unwrap_or(Value::Null);
        let input_schema = def
            .get("inputSchema")
            .cloned()
            .unwrap_or_else(|| json!({ "type": "object", "properties": {} }));
        json!({
            "name": name,
            "description": description,
            "input_schema": input_schema,
        })
    })
    .collect();
    Value::Array(tools)
}

/// Builds Anthropic Claude `tools` array for enabled tools.
pub fn build_anthropic_tools(include_vault_tools: bool, include_web_search: bool) -> Value {
    build_anthropic_tools_with_open_note(include_vault_tools, include_web_search, false)
}

/// Mutable provider conversation state carried across tool-calling rounds.
#[derive(Debug, Clone)]
pub struct ProviderConversation {
    pub provider: String,
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub body: Value,
}

impl ProviderConversation {
    /// Constructs the initial provider HTTP request state, attaching read-only vault tools and/or web search tools when requested.
    pub fn new(
        prefs: &AiPrefs,
        req: &AiChatRequest,
        include_vault_tools: bool,
        include_web_search: bool,
    ) -> Result<Self, String> {
        Self::new_with_open_note(prefs, req, include_vault_tools, include_web_search, false)
    }

    pub fn new_with_open_note(
        prefs: &AiPrefs,
        req: &AiChatRequest,
        include_vault_tools: bool,
        include_web_search: bool,
        include_open_note: bool,
    ) -> Result<Self, String> {
        let has_any_tools = include_vault_tools || include_web_search || include_open_note;
        let provider = prefs.provider.trim().to_ascii_lowercase();
        let model = prefs.model.trim();
        if model.is_empty() {
            return Err("Model name cannot be empty in AI settings".to_string());
        }
        if req.messages.is_empty() {
            return Err("At least one chat message is required".to_string());
        }
        let api_key = prefs.api_key.trim();

        if !matches!(provider.as_str(), "ollama" | "custom") && api_key.is_empty() {
            return Err(format!(
                "API key is required for provider '{}'. Open AI settings to add your key.",
                prefs.provider
            ));
        }

        let static_sys = req.system_prompt.trim();
        let stable_ctx = req
            .stable_context
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());

        match provider.as_str() {
            "gemini" => {
                let base = if prefs.base_url.trim().is_empty() {
                    "https://generativelanguage.googleapis.com/v1beta"
                } else {
                    prefs.base_url.trim().trim_end_matches('/')
                };
                let url = format!("{base}/models/{model}:streamGenerateContent?alt=sse");
                let coalesced = coalesce_consecutive_roles(&req.messages);
                let contents: Vec<Value> = coalesced
                    .into_iter()
                    .map(|(role, content)| {
                        let gem_role = if role == "assistant" { "model" } else { "user" };
                        json!({
                            "role": gem_role,
                            "parts": [{ "text": content }]
                        })
                    })
                    .collect();
                let mut body = json!({ "contents": contents });
                let mut system_parts: Vec<Value> = Vec::new();
                if !static_sys.is_empty() {
                    system_parts.push(json!({ "text": static_sys }));
                }
                if let Some(sc) = stable_ctx {
                    system_parts.push(json!({ "text": sc }));
                }
                if !system_parts.is_empty() {
                    body["system_instruction"] = json!({ "parts": system_parts });
                }
                if has_any_tools {
                    body["tools"] = build_gemini_tools_with_open_note(
                        include_vault_tools,
                        include_web_search,
                        include_open_note,
                    );
                }
                Ok(Self {
                    provider,
                    url,
                    headers: vec![
                        ("Content-Type".to_string(), "application/json".to_string()),
                        ("x-goog-api-key".to_string(), api_key.to_string()),
                    ],
                    body,
                })
            }
            "anthropic" => {
                let url = if prefs.base_url.trim().is_empty() {
                    "https://api.anthropic.com/v1/messages".to_string()
                } else {
                    prefs.base_url.trim().to_string()
                };
                let coalesced = coalesce_consecutive_roles(&req.messages);
                let messages: Vec<Value> = coalesced
                    .into_iter()
                    .map(|(role, content)| json!({ "role": role, "content": content }))
                    .collect();
                let mut body = json!({
                    "model": model,
                    "max_tokens": anthropic_max_tokens(model),
                    "stream": true,
                    "messages": messages,
                });
                let mut system_blocks: Vec<Value> = Vec::new();
                if !static_sys.is_empty() {
                    system_blocks.push(json!({
                        "type": "text",
                        "text": static_sys,
                        "cache_control": { "type": "ephemeral" }
                    }));
                }
                if let Some(sc) = stable_ctx {
                    system_blocks.push(json!({
                        "type": "text",
                        "text": sc,
                        "cache_control": { "type": "ephemeral" }
                    }));
                }
                if !system_blocks.is_empty() {
                    body["system"] = Value::Array(system_blocks);
                }
                if has_any_tools {
                    body["tools"] = build_anthropic_tools_with_open_note(
                        include_vault_tools,
                        include_web_search,
                        include_open_note,
                    );
                }
                Ok(Self {
                    provider,
                    url,
                    headers: vec![
                        ("Content-Type".to_string(), "application/json".to_string()),
                        ("x-api-key".to_string(), api_key.to_string()),
                        ("anthropic-version".to_string(), "2023-06-01".to_string()),
                    ],
                    body,
                })
            }
            "openai" | "openrouter" | "ollama" | "custom" => {
                let default_url = match provider.as_str() {
                    "openrouter" => "https://openrouter.ai/api/v1/chat/completions",
                    "ollama" => "http://localhost:11434/v1/chat/completions",
                    _ => "https://api.openai.com/v1/chat/completions",
                };
                let url = if prefs.base_url.trim().is_empty() {
                    default_url.to_string()
                } else {
                    prefs.base_url.trim().to_string()
                };

                let mut messages = Vec::with_capacity(req.messages.len() + 1);
                let combined_sys = match (static_sys.is_empty(), stable_ctx) {
                    (false, Some(sc)) => Some(format!("{static_sys}\n\n================\n\n{sc}")),
                    (false, None) => Some(static_sys.to_string()),
                    (true, Some(sc)) => Some(sc.to_string()),
                    (true, None) => None,
                };
                if let Some(sys_content) = combined_sys {
                    messages.push(json!({ "role": "system", "content": sys_content }));
                }
                for m in &req.messages {
                    messages.push(json!({ "role": m.role, "content": m.content }));
                }

                let mut body = json!({
                    "model": model,
                    "stream": true,
                    "messages": messages,
                });
                if has_any_tools {
                    body["tools"] = build_openai_tools_with_open_note(
                        include_vault_tools,
                        include_web_search,
                        include_open_note,
                    );
                }

                let mut headers =
                    vec![("Content-Type".to_string(), "application/json".to_string())];
                if !api_key.is_empty() {
                    headers.push(("Authorization".to_string(), format!("Bearer {api_key}")));
                }
                if provider == "openrouter" {
                    headers.push((
                        "HTTP-Referer".to_string(),
                        "https://skillweaver.local".to_string(),
                    ));
                    headers.push(("X-Title".to_string(), "Skillweaver".to_string()));
                }

                Ok(Self {
                    provider,
                    url,
                    headers,
                    body,
                })
            }
            other => Err(format!("Unsupported AI provider: {other}")),
        }
    }

    pub fn to_http_request(&self) -> ProviderHttpRequest {
        ProviderHttpRequest {
            url: self.url.clone(),
            headers: self.headers.clone(),
            body_json: self.body.to_string(),
        }
    }

    /// Removes `tools` from the request body for graceful fallback on models that reject tool schemas.
    pub fn disable_tools(&mut self) {
        if let Some(obj) = self.body.as_object_mut() {
            obj.remove("tools");
        }
    }

    /// Disables further tool calling on the final wrap-up synthesis turn while keeping
    /// prior tool-call history valid for each provider's schema rules.
    pub fn disable_tools_for_final_synthesis(&mut self) {
        match self.provider.as_str() {
            "gemini" => {
                self.body["toolConfig"] = json!({
                    "functionCallingConfig": { "mode": "NONE" }
                });
            }
            "anthropic" => {
                self.body["tool_choice"] = json!({ "type": "none" });
            }
            "openai" | "openrouter" => {
                self.body["tool_choice"] = Value::String("none".to_string());
            }
            _ => {
                if let Some(obj) = self.body.as_object_mut() {
                    obj.remove("tools");
                    obj.remove("tool_choice");
                }
            }
        }
    }

    /// Appends the model's tool-call turn and the executed tool results for the next round.
    pub fn append_tool_round(&mut self, turn: &SseTurnOutput, results: &[ExecutedToolResult]) {
        match self.provider.as_str() {
            "gemini" => {
                let model_parts = if !turn.gemini_model_parts.is_empty() {
                    turn.gemini_model_parts.clone()
                } else {
                    let mut parts = Vec::new();
                    if !turn.text.is_empty() {
                        parts.push(json!({ "text": turn.text }));
                    }
                    for call in &turn.tool_calls {
                        let mut fc = json!({
                            "name": call.name,
                            "args": call.args,
                        });
                        if call.gemini_has_id {
                            fc["id"] = Value::String(call.id.clone());
                        }
                        let mut part = json!({ "functionCall": fc });
                        if let Some(sig) = &call.thought_signature {
                            part["thoughtSignature"] = Value::String(sig.clone());
                        }
                        parts.push(part);
                    }
                    parts
                };

                let response_parts: Vec<Value> = results
                    .iter()
                    .map(|res| {
                        let payload = if res.is_error {
                            json!({ "error": res.content })
                        } else {
                            json!({ "result": res.content })
                        };
                        let mut fr = json!({
                            "name": res.name,
                            "response": payload,
                        });
                        if res.gemini_has_id {
                            fr["id"] = Value::String(res.id.clone());
                        }
                        json!({ "functionResponse": fr })
                    })
                    .collect();

                if let Some(contents) = self.body.get_mut("contents").and_then(Value::as_array_mut)
                {
                    contents.push(json!({ "role": "model", "parts": model_parts }));
                    contents.push(json!({ "role": "user", "parts": response_parts }));
                }
            }
            "anthropic" => {
                let mut assistant_blocks = Vec::new();
                if !turn.text.is_empty() {
                    assistant_blocks.push(json!({ "type": "text", "text": turn.text }));
                }
                for call in &turn.tool_calls {
                    let input = if call.args.is_object() {
                        call.args.clone()
                    } else {
                        json!({})
                    };
                    assistant_blocks.push(json!({
                        "type": "tool_use",
                        "id": call.id,
                        "name": call.name,
                        "input": input,
                    }));
                }

                let result_blocks: Vec<Value> = results
                    .iter()
                    .map(|res| {
                        let mut blk = json!({
                            "type": "tool_result",
                            "tool_use_id": res.id,
                            "content": res.content,
                        });
                        if res.is_error {
                            blk["is_error"] = Value::Bool(true);
                        }
                        blk
                    })
                    .collect();

                if let Some(messages) = self.body.get_mut("messages").and_then(Value::as_array_mut)
                {
                    messages.push(json!({ "role": "assistant", "content": assistant_blocks }));
                    messages.push(json!({ "role": "user", "content": result_blocks }));
                }
            }
            _ => {
                let tool_calls: Vec<Value> = turn
                    .tool_calls
                    .iter()
                    .map(|call| {
                        let args_str =
                            serde_json::to_string(&call.args).unwrap_or_else(|_| "{}".to_string());
                        json!({
                            "id": call.id,
                            "type": "function",
                            "function": {
                                "name": call.name,
                                "arguments": args_str,
                            }
                        })
                    })
                    .collect();

                let content_val = if turn.text.is_empty() {
                    Value::Null
                } else {
                    Value::String(turn.text.clone())
                };

                if let Some(messages) = self.body.get_mut("messages").and_then(Value::as_array_mut)
                {
                    messages.push(json!({
                        "role": "assistant",
                        "content": content_val,
                        "tool_calls": tool_calls,
                    }));
                    for res in results {
                        messages.push(json!({
                            "role": "tool",
                            "tool_call_id": res.id,
                            "content": res.content,
                        }));
                    }
                }
            }
        }
    }
}

fn clip_label(s: &str, max_chars: usize) -> String {
    let clean: String = s.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut chars = clean.chars();
    let taken: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{taken}...")
    } else {
        taken
    }
}

/// Formats a compact single-line summary of tool arguments for live UI pills.
pub fn summarize_tool_args(name: &str, args: &Value) -> String {
    let raw = match name {
        "resolve_block" => args
            .get("target_ref")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        "read_note" | "get_note_outline" => args
            .get("rel_path")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        "search_vault" => {
            let q = args.get("query").and_then(Value::as_str).unwrap_or("");
            match args
                .get("folder")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                Some(folder) => format!("{q} in {folder}"),
                None => q.to_string(),
            }
        }
        "graph_neighborhood" => {
            let center = args.get("center").and_then(Value::as_str).unwrap_or("");
            let depth = args.get("depth").and_then(Value::as_u64).unwrap_or(1);
            if depth > 1 {
                format!("{center}, d={depth}")
            } else {
                center.to_string()
            }
        }
        "list_notes" => {
            if let Some(folder) = args
                .get("folder")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                folder.to_string()
            } else if let Some(limit) = args.get("limit").and_then(Value::as_u64) {
                format!("limit={limit}")
            } else {
                String::new()
            }
        }
        "find_graph_paths" => {
            let src = args.get("source").and_then(Value::as_str).unwrap_or("");
            let dst = args.get("target").and_then(Value::as_str).unwrap_or("");
            format!("{src} -> {dst}")
        }
        "get_vault_graph" => match args.get("max_nodes").and_then(Value::as_u64) {
            Some(n) => format!("top {n}"),
            None => String::new(),
        },
        "web_search" => args
            .get("query")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string(),
        "fetch_url" => {
            let raw_url = args.get("url").and_then(Value::as_str).unwrap_or("").trim();
            if let Ok(parsed) = reqwest::Url::parse(raw_url) {
                let host = parsed.host_str().unwrap_or("");
                let path = parsed.path();
                if path.is_empty() || path == "/" {
                    host.to_string()
                } else {
                    format!("{host}{path}")
                }
            } else {
                raw_url.to_string()
            }
        }
        _ => String::new(),
    };
    clip_label(&raw, 64)
}

/// Detects HTTP 400/422 responses indicating a provider or local model rejects `tools` declarations.
pub fn is_tool_unsupported_http_error(status: u16, raw_body: &str) -> bool {
    if status != 400 && status != 422 {
        return false;
    }
    let lower = raw_body.to_ascii_lowercase();
    let direct_phrases = [
        "does not support tools",
        "does not support function",
        "tool use is not supported",
        "tools are not supported",
        "tools is not supported",
        "function calling is not supported",
        "function calling is not enabled",
        "not support tool",
        "no endpoints found that support tool use",
    ];
    if direct_phrases.iter().any(|p| lower.contains(p)) {
        return true;
    }
    let mentions_tools = lower.contains("tool") || lower.contains("function");
    let mentions_rejection = lower.contains("unsupported")
        || lower.contains("not supported")
        || lower.contains("unknown field")
        || lower.contains("unknown name")
        || lower.contains("unrecognized field");
    mentions_tools && mentions_rejection
}

fn unwrap_tool_result_envelope(payload: &str) -> &str {
    let trimmed = payload.trim();
    for (open, close) in [
        ("<tool_result", "</tool_result>"),
        ("<web_result", "</web_result>"),
    ] {
        if let Some(rest) = trimmed.strip_prefix(open) {
            if let Some(gt_idx) = rest.find('>') {
                let inner = &rest[gt_idx + 1..];
                let without_close = inner.strip_suffix(close).unwrap_or(inner);
                return without_close.trim();
            }
        }
    }
    trimmed
}

/// Builds a bounded UTF-8-safe preview of a tool's raw output for UI inspection and chat export.
pub fn build_tool_output_preview(payload: &str) -> Option<String> {
    let raw = unwrap_tool_result_envelope(payload);
    if raw.is_empty() {
        return None;
    }
    if let Some((cut_byte, _)) = raw.char_indices().nth(MAX_TOOL_PREVIEW_CHARS) {
        Some(format!("{}\n...[truncated]", &raw[..cut_byte]))
    } else {
        Some(raw.to_string())
    }
}

fn push_evidence_path(raw: &str, out: &mut Vec<String>, seen: &mut HashSet<String>) {
    if out.len() >= MAX_EVIDENCE_PATHS {
        return;
    }
    let normalized = raw.trim().replace('\\', "/");
    let clean = normalized.strip_prefix("./").unwrap_or(&normalized).trim();
    if clean.is_empty() {
        return;
    }
    let key = clean.to_ascii_lowercase();
    if seen.insert(key) {
        out.push(clean.to_string());
    }
}

fn collect_evidence_from_value(val: &Value, out: &mut Vec<String>, seen: &mut HashSet<String>) {
    if out.len() >= MAX_EVIDENCE_PATHS {
        return;
    }
    match val {
        Value::Object(map) => {
            for (k, v) in map {
                if out.len() >= MAX_EVIDENCE_PATHS {
                    break;
                }
                match k.as_str() {
                    "rel_path" | "from" | "to" | "source" | "target" | "center" => {
                        if let Some(s) = v.as_str() {
                            push_evidence_path(s, out, seen);
                        } else {
                            collect_evidence_from_value(v, out, seen);
                        }
                    }
                    "notes" | "backlinks" | "nodes" => {
                        if let Some(arr) = v.as_array() {
                            for item in arr {
                                if let Some(s) = item.as_str() {
                                    push_evidence_path(s, out, seen);
                                } else {
                                    collect_evidence_from_value(item, out, seen);
                                }
                            }
                        }
                    }
                    "node_meta" => {
                        if let Some(meta_map) = v.as_object() {
                            for rel in meta_map.keys() {
                                push_evidence_path(rel, out, seen);
                            }
                        }
                    }
                    _ => collect_evidence_from_value(v, out, seen),
                }
            }
        }
        Value::Array(arr) => {
            for item in arr {
                if out.len() >= MAX_EVIDENCE_PATHS {
                    break;
                }
                collect_evidence_from_value(item, out, seen);
            }
        }
        _ => {}
    }
}

fn collect_evidence_paths_from_payload(
    raw_payload: &str,
    out: &mut Vec<String>,
    seen: &mut HashSet<String>,
) {
    let inner = unwrap_tool_result_envelope(raw_payload);
    if let Ok(val) = serde_json::from_str::<Value>(inner) {
        collect_evidence_from_value(&val, out, seen);
    }
}

/// Classifies tool execution outcomes for UI pill telemetry and evidence guard attachment.
pub(crate) fn classify_tool_result(
    tool_name: &str,
    is_error: bool,
    raw_payload: &str,
) -> (&'static str, bool) {
    if is_error {
        return ("error", false);
    }
    let inner = unwrap_tool_result_envelope(raw_payload);
    let Ok(v) = serde_json::from_str::<Value>(inner) else {
        return ("ok", false);
    };
    let truncated = v.get("truncated").and_then(Value::as_bool).unwrap_or(false);

    match tool_name {
        "find_graph_paths" => {
            let status_str = v.get("status").and_then(Value::as_str).unwrap_or("");
            let empty_paths = v
                .get("paths")
                .and_then(Value::as_array)
                .is_some_and(Vec::is_empty);
            if status_str == "no_path_within_max_hops"
                || status_str == "source_not_found"
                || status_str == "target_not_found"
                || empty_paths
            {
                return ("empty", true);
            }
            let visit_cap_hit = v
                .get("visit_cap_hit")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            if truncated || visit_cap_hit {
                return ("partial", false);
            }
        }
        "graph_neighborhood" => {
            let empty_neighbors = v
                .get("neighbors")
                .and_then(Value::as_array)
                .is_some_and(Vec::is_empty);
            if empty_neighbors {
                return ("empty", true);
            }
            let has_cursor = v.get("next_cursor").is_some_and(|c| !c.is_null());
            if truncated || has_cursor {
                return ("partial", false);
            }
        }
        "search_vault" => {
            let empty_hits = v
                .get("hits")
                .and_then(Value::as_array)
                .is_some_and(Vec::is_empty);
            let top_status = v.get("status").and_then(Value::as_str).unwrap_or("");
            if empty_hits || top_status == "no_matches" {
                return ("empty", true);
            }
            let all_partial = v.get("hits").and_then(Value::as_array).is_some_and(|hits| {
                !hits.is_empty()
                    && hits.iter().all(|h| {
                        h.get("status").and_then(Value::as_str) == Some("partial_matches_only")
                    })
            });
            if truncated || all_partial || top_status == "partial_matches_only" {
                return ("partial", false);
            }
        }
        "list_notes" => {
            let notes_len = v.get("notes").and_then(Value::as_array).map(Vec::len);
            if notes_len == Some(0) {
                return ("empty", true);
            }
            let total = v.get("total").and_then(Value::as_u64).map(|n| n as usize);
            let has_cursor = v.get("next_cursor").is_some_and(|c| !c.is_null());
            if truncated || has_cursor || notes_len.zip(total).is_some_and(|(len, tot)| len < tot) {
                return ("partial", false);
            }
        }
        "web_search" => {
            let empty_results = v
                .get("results")
                .and_then(Value::as_array)
                .is_some_and(Vec::is_empty);
            let count_zero = v.get("result_count").and_then(Value::as_u64) == Some(0);
            if empty_results || count_zero {
                return ("empty", true);
            }
        }
        "fetch_url" => {
            if truncated {
                return ("partial", false);
            }
        }
        _ => {
            if truncated {
                return ("partial", false);
            }
        }
    }

    ("ok", false)
}

/// Executes the bounded multi-round Vault Tools loop against injectable HTTP and tool executors.
#[cfg(test)]
pub(super) async fn run_tool_agent_loop<FSend, FutSend, FExec, FutExec, FEvent>(
    request_id: &str,
    conversation: &mut ProviderConversation,
    initial_tools_enabled: bool,
    cancelled: &Arc<AtomicBool>,
    send_round: FSend,
    exec_tool: FExec,
    on_event: FEvent,
) where
    FSend: FnMut(usize, ProviderHttpRequest) -> FutSend,
    FutSend: Future<Output = Result<SseTurnOutput, RoundHttpError>>,
    FExec: FnMut(String, Value) -> FutExec,
    FutExec: Future<Output = (Result<String, String>, u64)>,
    FEvent: FnMut(AiStreamEvent),
{
    run_tool_agent_loop_with_context(
        request_id,
        conversation,
        initial_tools_enabled,
        &[],
        cancelled,
        send_round,
        exec_tool,
        on_event,
    )
    .await;
}

/// Executes the bounded multi-round Vault Tools loop while tracking grounded `evidence_paths`.
#[allow(clippy::too_many_arguments)]
pub(super) async fn run_tool_agent_loop_with_context<FSend, FutSend, FExec, FutExec, FEvent>(
    request_id: &str,
    conversation: &mut ProviderConversation,
    initial_tools_enabled: bool,
    initial_context_paths: &[String],
    cancelled: &Arc<AtomicBool>,
    mut send_round: FSend,
    mut exec_tool: FExec,
    mut on_event: FEvent,
) where
    FSend: FnMut(usize, ProviderHttpRequest) -> FutSend,
    FutSend: Future<Output = Result<SseTurnOutput, RoundHttpError>>,
    FExec: FnMut(String, Value) -> FutExec,
    FutExec: Future<Output = (Result<String, String>, u64)>,
    FEvent: FnMut(AiStreamEvent),
{
    let mut round = 0usize;
    let mut tools_enabled = initial_tools_enabled;
    let mut retried_without_tools = false;
    let mut evidence_paths: Vec<String> = Vec::new();
    let mut evidence_seen: HashSet<String> = HashSet::new();
    for p in initial_context_paths {
        push_evidence_path(p, &mut evidence_paths, &mut evidence_seen);
    }

    loop {
        if cancelled.load(Ordering::SeqCst) {
            return;
        }

        let turn = match send_round(round, conversation.to_http_request()).await {
            Ok(t) => t,
            Err(RoundHttpError::HttpStatus {
                status,
                raw_body,
                display_message,
            }) => {
                if round == 0
                    && tools_enabled
                    && !retried_without_tools
                    && is_tool_unsupported_http_error(status, &raw_body)
                {
                    retried_without_tools = true;
                    tools_enabled = false;
                    conversation.disable_tools();
                    continue;
                }
                if !cancelled.load(Ordering::SeqCst) {
                    on_event(AiStreamEvent::error(
                        request_id,
                        format!("HTTP {status}: {display_message}"),
                    ));
                }
                return;
            }
            Err(RoundHttpError::Transport(msg)) => {
                if !cancelled.load(Ordering::SeqCst) {
                    on_event(AiStreamEvent::error(request_id, msg));
                }
                return;
            }
        };

        if cancelled.load(Ordering::SeqCst) {
            return;
        }

        if !tools_enabled || turn.tool_calls.is_empty() {
            on_event(AiStreamEvent::done(
                request_id,
                normalize_finish_reason(turn.finish_reason),
                Some(evidence_paths),
            ));
            return;
        }

        if round >= MAX_TOOL_ROUNDS {
            on_event(AiStreamEvent::done(
                request_id,
                Some("tool_round_limit".to_string()),
                Some(evidence_paths),
            ));
            return;
        }

        let mut results = Vec::with_capacity(turn.tool_calls.len());
        for call in &turn.tool_calls {
            if cancelled.load(Ordering::SeqCst) {
                return;
            }

            let args_summary = summarize_tool_args(&call.name, &call.args);
            on_event(AiStreamEvent::tool_call(
                request_id,
                &call.id,
                &call.name,
                &args_summary,
            ));

            let (exec_res, duration_ms) = if let Some(parse_err) = &call.args_parse_error {
                (
                    Err(format!(
                        "Invalid JSON arguments for tool '{}': {parse_err}",
                        call.name
                    )),
                    0,
                )
            } else {
                exec_tool(call.name.clone(), call.args.clone()).await
            };

            if cancelled.load(Ordering::SeqCst) {
                return;
            }

            let (is_error, mut content, err_text) = match exec_res {
                Ok(payload) => (false, payload, String::new()),
                Err(err) => (true, err.clone(), clip_label(&err, 140)),
            };
            let is_web_tool = matches!(call.name.as_str(), "web_search" | "fetch_url");
            let output_preview = build_tool_output_preview(&content);
            let (tool_status, needs_evidence_guard) =
                classify_tool_result(&call.name, is_error, &content);
            if !is_error && !is_web_tool {
                collect_evidence_paths_from_payload(
                    &content,
                    &mut evidence_paths,
                    &mut evidence_seen,
                );
            }
            if needs_evidence_guard {
                if is_web_tool {
                    content.push_str(
                        "\n[WEB EVIDENCE GUARD] Web search returned no matching results. Never invent URLs, web facts, or citations that were not returned by web_search or fetch_url.",
                    );
                } else {
                    content.push_str(
                        "\n[EVIDENCE GUARD] No matching vault notes or graph paths were returned. Never invent vault note names, file paths, neighbors, or claim anything came from the vault. If this is a general question unrelated to the user's vault notes, briefly note that nothing matched in the vault and answer from general knowledge.",
                    );
                }
            }

            on_event(AiStreamEvent::tool_result(
                request_id,
                &call.id,
                &call.name,
                &args_summary,
                !is_error,
                tool_status,
                duration_ms,
                err_text,
                output_preview,
            ));

            results.push(ExecutedToolResult {
                id: call.id.clone(),
                name: call.name.clone(),
                content,
                is_error,
                duration_ms,
                gemini_has_id: call.gemini_has_id,
            });
        }

        if round + 1 >= MAX_TOOL_ROUNDS {
            if let Some(last) = results.last_mut() {
                last.content.push_str(
                    "\n[Note: Maximum tool rounds reached. Synthesize your final answer now using all tool results gathered so far without calling any more tools.]",
                );
            }
            conversation.append_tool_round(&turn, &results);
            conversation.disable_tools_for_final_synthesis();
            tools_enabled = false;
            round += 1;
            continue;
        }

        conversation.append_tool_round(&turn, &results);
        round += 1;
    }
}

#[cfg(test)]
#[path = "tools_tests.rs"]
mod tests;
