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

//! Streaming SSE tool-call accumulators for Gemini, OpenAI-compatible, and Anthropic protocols.

use serde_json::{json, Value};
use std::collections::BTreeMap;

use super::tools::{PendingToolCall, SseTurnOutput, MAX_TOOL_CALLS_PER_ROUND};

#[derive(Debug, Default)]
struct OpenAiPartialCall {
    id: String,
    name: String,
    arguments_raw: String,
}

#[derive(Debug, Default)]
struct AnthropicPartialToolUse {
    id: String,
    name: String,
    partial_json: String,
    initial_input: Option<Value>,
}

/// Accumulates visible text, finish reason, and tool calls across SSE `data:` payloads for one turn.
#[derive(Debug)]
pub struct SseTurnAccumulator {
    provider: String,
    round: usize,
    text: String,
    finish_reason: Option<String>,
    openai_calls: BTreeMap<usize, OpenAiPartialCall>,
    anthropic_calls: BTreeMap<usize, AnthropicPartialToolUse>,
    gemini_calls: Vec<PendingToolCall>,
    gemini_model_parts: Vec<Value>,
}

impl SseTurnAccumulator {
    pub fn new(provider: &str, round: usize) -> Self {
        Self {
            provider: provider.trim().to_ascii_lowercase(),
            round,
            text: String::new(),
            finish_reason: None,
            openai_calls: BTreeMap::new(),
            anthropic_calls: BTreeMap::new(),
            gemini_calls: Vec::new(),
            gemini_model_parts: Vec::new(),
        }
    }

    fn push_gemini_plain_text_part(&mut self, text: &str) {
        if let Some(last) = self.gemini_model_parts.last_mut() {
            if let Some(obj) = last.as_object_mut() {
                if obj.len() == 1 && obj.contains_key("text") {
                    if let Some(existing) = obj.get("text").and_then(Value::as_str) {
                        let combined = format!("{existing}{text}");
                        obj.insert("text".to_string(), Value::String(combined));
                        return;
                    }
                }
            }
        }
        self.gemini_model_parts.push(json!({ "text": text }));
    }

    /// Consumes a single SSE JSON payload and returns any newly visible assistant text delta.
    pub fn feed_json(&mut self, data_line: &str) -> Option<String> {
        let val: Value = serde_json::from_str(data_line).ok()?;
        match self.provider.as_str() {
            "gemini" => self.feed_gemini(&val),
            "anthropic" => self.feed_anthropic(&val),
            _ => self.feed_openai_compat(&val),
        }
    }

    fn feed_gemini(&mut self, val: &Value) -> Option<String> {
        let cand = val.get("candidates")?.get(0)?;
        if let Some(reason) = cand
            .get("finishReason")
            .and_then(Value::as_str)
            .filter(|s| *s != "FINISH_REASON_UNSPECIFIED")
        {
            let trimmed = reason.trim();
            if !trimmed.is_empty() {
                self.finish_reason = Some(trimmed.to_string());
            }
        }

        let parts = cand.get("content")?.get("parts")?.as_array()?;
        let mut visible_out = String::new();

        for part in parts {
            if let Some(fc) = part.get("functionCall").and_then(Value::as_object) {
                let name = fc
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_string();
                // Unnamed calls and calls past the round cap must not enter
                // `gemini_model_parts`, or the next turn's functionResponse count mismatches.
                if name.is_empty() || self.gemini_calls.len() >= MAX_TOOL_CALLS_PER_ROUND {
                    continue;
                }
                self.gemini_model_parts.push(part.clone());
                let args = fc
                    .get("args")
                    .cloned()
                    .filter(Value::is_object)
                    .unwrap_or_else(|| json!({}));
                let raw_id = fc
                    .get("id")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let gemini_has_id = raw_id.is_some();
                let id = raw_id
                    .map(ToString::to_string)
                    .unwrap_or_else(|| format!("call_{}_{}", self.round, self.gemini_calls.len()));
                let thought_signature = part
                    .get("thoughtSignature")
                    .or_else(|| part.get("thought_signature"))
                    .and_then(Value::as_str)
                    .map(ToString::to_string);
                self.gemini_calls.push(PendingToolCall {
                    id,
                    name,
                    args,
                    args_parse_error: None,
                    thought_signature,
                    gemini_has_id,
                });
                continue;
            }

            let is_thought = part.get("thought").and_then(Value::as_bool) == Some(true);
            let has_sig =
                part.get("thoughtSignature").is_some() || part.get("thought_signature").is_some();
            if is_thought {
                if has_sig || part.get("text").and_then(Value::as_str).is_some() {
                    self.gemini_model_parts.push(part.clone());
                }
                continue;
            }

            if let Some(t) = part.get("text").and_then(Value::as_str) {
                if !t.is_empty() {
                    visible_out.push_str(t);
                    self.text.push_str(t);
                    if has_sig {
                        self.gemini_model_parts.push(part.clone());
                    } else {
                        self.push_gemini_plain_text_part(t);
                    }
                }
            }
        }

        if visible_out.is_empty() {
            None
        } else {
            Some(visible_out)
        }
    }

    fn feed_anthropic(&mut self, val: &Value) -> Option<String> {
        let ev_type = val.get("type").and_then(Value::as_str)?;
        match ev_type {
            "content_block_start" => {
                let idx = val.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
                let block = val.get("content_block")?;
                let block_type = block.get("type").and_then(Value::as_str).unwrap_or("");
                if block_type == "tool_use" {
                    let id = block
                        .get("id")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .trim()
                        .to_string();
                    let name = block
                        .get("name")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .trim()
                        .to_string();
                    let initial_input = block
                        .get("input")
                        .cloned()
                        .filter(|v| v.as_object().is_some_and(|m| !m.is_empty()));
                    self.anthropic_calls.insert(
                        idx,
                        AnthropicPartialToolUse {
                            id,
                            name,
                            partial_json: String::new(),
                            initial_input,
                        },
                    );
                    None
                } else if block_type == "text" {
                    let t = block
                        .get("text")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())?;
                    self.text.push_str(t);
                    Some(t.to_string())
                } else {
                    None
                }
            }
            "content_block_delta" => {
                let idx = val.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
                let delta = val.get("delta")?;
                let delta_type = delta.get("type").and_then(Value::as_str).unwrap_or("");
                if delta_type == "input_json_delta" || delta.get("partial_json").is_some() {
                    if let Some(chunk) = delta.get("partial_json").and_then(Value::as_str) {
                        if let Some(entry) = self.anthropic_calls.get_mut(&idx) {
                            entry.partial_json.push_str(chunk);
                        }
                    }
                    None
                } else {
                    let t = delta
                        .get("text")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())?;
                    self.text.push_str(t);
                    Some(t.to_string())
                }
            }
            "message_delta" => {
                if let Some(reason) = val
                    .get("delta")
                    .and_then(|d| d.get("stop_reason"))
                    .and_then(Value::as_str)
                {
                    let trimmed = reason.trim();
                    if !trimmed.is_empty() {
                        self.finish_reason = Some(trimmed.to_string());
                    }
                }
                None
            }
            _ => None,
        }
    }

    fn feed_openai_compat(&mut self, val: &Value) -> Option<String> {
        let choice = val.get("choices")?.get(0)?;
        if let Some(reason) = choice.get("finish_reason").and_then(Value::as_str) {
            let trimmed = reason.trim();
            if !trimmed.is_empty() {
                self.finish_reason = Some(trimmed.to_string());
            }
        }

        if let Some(delta_calls) = choice
            .get("delta")
            .and_then(|d| d.get("tool_calls"))
            .and_then(Value::as_array)
        {
            for (fallback_idx, tc) in delta_calls.iter().enumerate() {
                let idx = tc
                    .get("index")
                    .and_then(Value::as_u64)
                    .map(|n| n as usize)
                    .unwrap_or(fallback_idx);
                let entry = self.openai_calls.entry(idx).or_default();
                if let Some(id) = tc
                    .get("id")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    entry.id = id.to_string();
                }
                if let Some(func) = tc.get("function") {
                    if let Some(name) = func.get("name").and_then(Value::as_str) {
                        if !name.is_empty() {
                            merge_openai_tool_name(&mut entry.name, name);
                        }
                    }
                    if let Some(args_str) = func.get("arguments").and_then(Value::as_str) {
                        entry.arguments_raw.push_str(args_str);
                    } else if let Some(args_obj) = func.get("arguments").filter(|v| v.is_object()) {
                        entry.arguments_raw = args_obj.to_string();
                    }
                }
            }
        } else if let Some(msg_calls) = choice
            .get("message")
            .and_then(|m| m.get("tool_calls"))
            .and_then(Value::as_array)
        {
            for (fallback_idx, tc) in msg_calls.iter().enumerate() {
                let idx = tc
                    .get("index")
                    .and_then(Value::as_u64)
                    .map(|n| n as usize)
                    .unwrap_or(fallback_idx);
                let entry = self.openai_calls.entry(idx).or_default();
                if let Some(id) = tc
                    .get("id")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    entry.id = id.to_string();
                }
                if let Some(func) = tc.get("function") {
                    if let Some(name) = func.get("name").and_then(Value::as_str) {
                        entry.name = name.to_string();
                    }
                    if let Some(args_str) = func.get("arguments").and_then(Value::as_str) {
                        entry.arguments_raw = args_str.to_string();
                    } else if let Some(args_obj) = func.get("arguments").filter(|v| v.is_object()) {
                        entry.arguments_raw = args_obj.to_string();
                    }
                }
            }
        }

        let delta_text = choice
            .get("delta")
            .and_then(|d| d.get("content"))
            .and_then(Value::as_str)
            .or_else(|| {
                choice
                    .get("message")
                    .and_then(|m| m.get("content"))
                    .and_then(Value::as_str)
            })
            .filter(|s| !s.is_empty())?;
        self.text.push_str(delta_text);
        Some(delta_text.to_string())
    }

    /// True when a tool-call arguments buffer is non-empty and not a JSON object.
    /// Those calls are incomplete because the socket closed mid-argument.
    pub fn has_truncated_tool_json(&self) -> bool {
        match self.provider.as_str() {
            "gemini" => false,
            "anthropic" => self.anthropic_calls.values().any(|call| {
                let raw = call.partial_json.trim();
                !raw.is_empty() && parse_tool_args_json(raw).1.is_some()
            }),
            _ => self.openai_calls.values().any(|call| {
                let raw = call.arguments_raw.trim();
                !raw.is_empty() && parse_tool_args_json(raw).1.is_some()
            }),
        }
    }

    /// Finalizes accumulated tool calls for the round.
    pub fn finish(self) -> SseTurnOutput {
        let mut tool_calls = match self.provider.as_str() {
            "gemini" => self.gemini_calls,
            "anthropic" => self
                .anthropic_calls
                .into_iter()
                .filter_map(|(idx, call)| {
                    let name = call.name.trim().to_string();
                    if name.is_empty() {
                        return None;
                    }
                    let id = if call.id.trim().is_empty() {
                        format!("toolu_{}_{}", self.round, idx)
                    } else {
                        call.id
                    };
                    let (args, args_parse_error) = if call.partial_json.trim().is_empty() {
                        (call.initial_input.unwrap_or_else(|| json!({})), None)
                    } else {
                        parse_tool_args_json(&call.partial_json)
                    };
                    Some(PendingToolCall {
                        id,
                        name,
                        args,
                        args_parse_error,
                        thought_signature: None,
                        gemini_has_id: false,
                    })
                })
                .collect(),
            _ => self
                .openai_calls
                .into_iter()
                .filter_map(|(idx, call)| {
                    let name = call.name.trim().to_string();
                    if name.is_empty() {
                        return None;
                    }
                    let id = if call.id.trim().is_empty() {
                        format!("call_{}_{}", self.round, idx)
                    } else {
                        call.id
                    };
                    let (args, args_parse_error) = if call.arguments_raw.trim().is_empty() {
                        (json!({}), None)
                    } else {
                        parse_tool_args_json(&call.arguments_raw)
                    };
                    Some(PendingToolCall {
                        id,
                        name,
                        args,
                        args_parse_error,
                        thought_signature: None,
                        gemini_has_id: false,
                    })
                })
                .collect(),
        };

        if tool_calls.len() > MAX_TOOL_CALLS_PER_ROUND {
            tool_calls.truncate(MAX_TOOL_CALLS_PER_ROUND);
        }

        SseTurnOutput {
            text: self.text,
            finish_reason: self.finish_reason,
            tool_calls,
            gemini_model_parts: self.gemini_model_parts,
        }
    }
}

fn merge_openai_tool_name(entry_name: &mut String, name: &str) {
    if entry_name.is_empty() {
        *entry_name = name.to_string();
    } else if entry_name == name {
        // Proxy repeated the full name ("read_note" then "read_note"): ignore.
    } else if name.starts_with(&*entry_name) {
        // Cumulative chunk ("read" then "read_note"): replace with the longer name.
        *entry_name = name.to_string();
    } else {
        // Standard OpenAI delta fragment ("read" then "_note"): append.
        entry_name.push_str(name);
    }
}

fn parse_tool_args_json(raw: &str) -> (Value, Option<String>) {
    match serde_json::from_str::<Value>(raw.trim()) {
        Ok(Value::Object(map)) => (Value::Object(map), None),
        Ok(_) => (
            json!({}),
            Some("Tool arguments must be a JSON object".to_string()),
        ),
        Err(e) => (json!({}), Some(e.to_string())),
    }
}
