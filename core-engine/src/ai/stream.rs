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

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::async_runtime::JoinHandle;
use tauri::{AppHandle, Emitter};

use super::http::{
    apply_headers, build_streaming_http_client, extract_http_error_message, sanitize_error_text,
};
use super::prefs::{load_ai_prefs, AiPrefs};
use super::sse_tools::SseTurnAccumulator;
use super::tools::{ProviderConversation, RoundHttpError, SseTurnOutput};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AiChatMessage {
    pub role: String,
    pub content: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AiChatRequest {
    pub request_id: String,
    pub system_prompt: String,
    #[serde(default)]
    pub stable_context: Option<String>,
    pub messages: Vec<AiChatMessage>,
    #[serde(default)]
    pub enable_vault_tools: bool,
    #[serde(default)]
    pub enable_web_search: bool,
    #[serde(default)]
    pub context_paths: Vec<String>,
    #[serde(default)]
    pub open_note: Option<super::open_note_tools::OpenNoteSnapshot>,
}

#[derive(Debug, Clone, Serialize)]
pub struct AiStreamEvent {
    pub request_id: String,
    pub kind: String,
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub finish_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_args: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_ok: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output_preview: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub evidence_paths: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub approval_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub approval_target: Option<String>,
}

impl AiStreamEvent {
    pub fn delta(request_id: impl Into<String>, text: impl Into<String>) -> Self {
        Self {
            request_id: request_id.into(),
            kind: "delta".to_string(),
            text: text.into(),
            finish_reason: None,
            tool_call_id: None,
            tool_name: None,
            tool_args: None,
            tool_ok: None,
            tool_status: None,
            duration_ms: None,
            output_preview: None,
            evidence_paths: None,
            approval_id: None,
            approval_target: None,
        }
    }

    pub fn done(
        request_id: impl Into<String>,
        finish_reason: Option<String>,
        evidence_paths: Option<Vec<String>>,
    ) -> Self {
        Self {
            request_id: request_id.into(),
            kind: "done".to_string(),
            text: String::new(),
            finish_reason,
            tool_call_id: None,
            tool_name: None,
            tool_args: None,
            tool_ok: None,
            tool_status: None,
            duration_ms: None,
            output_preview: None,
            evidence_paths,
            approval_id: None,
            approval_target: None,
        }
    }

    pub fn error(request_id: impl Into<String>, text: impl Into<String>) -> Self {
        Self {
            request_id: request_id.into(),
            kind: "error".to_string(),
            text: text.into(),
            finish_reason: None,
            tool_call_id: None,
            tool_name: None,
            tool_args: None,
            tool_ok: None,
            tool_status: None,
            duration_ms: None,
            output_preview: None,
            evidence_paths: None,
            approval_id: None,
            approval_target: None,
        }
    }

    pub fn tool_call(
        request_id: impl Into<String>,
        call_id: impl Into<String>,
        name: impl Into<String>,
        args_summary: impl Into<String>,
    ) -> Self {
        Self {
            request_id: request_id.into(),
            kind: "tool_call".to_string(),
            text: String::new(),
            finish_reason: None,
            tool_call_id: Some(call_id.into()),
            tool_name: Some(name.into()),
            tool_args: Some(args_summary.into()),
            tool_ok: None,
            tool_status: None,
            duration_ms: None,
            output_preview: None,
            evidence_paths: None,
            approval_id: None,
            approval_target: None,
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn tool_result(
        request_id: impl Into<String>,
        call_id: impl Into<String>,
        name: impl Into<String>,
        args_summary: impl Into<String>,
        ok: bool,
        tool_status: impl Into<String>,
        duration_ms: u64,
        err_text: impl Into<String>,
        output_preview: Option<String>,
    ) -> Self {
        Self {
            request_id: request_id.into(),
            kind: "tool_result".to_string(),
            text: err_text.into(),
            finish_reason: None,
            tool_call_id: Some(call_id.into()),
            tool_name: Some(name.into()),
            tool_args: Some(args_summary.into()),
            tool_ok: Some(ok),
            tool_status: Some(tool_status.into()),
            duration_ms: Some(duration_ms),
            output_preview,
            evidence_paths: None,
            approval_id: None,
            approval_target: None,
        }
    }

    pub fn approval_request(
        request_id: impl Into<String>,
        approval_id: impl Into<String>,
        tool_name: impl Into<String>,
        target: impl Into<String>,
        reason: impl Into<String>,
    ) -> Self {
        Self {
            request_id: request_id.into(),
            kind: "approval_request".to_string(),
            text: reason.into(),
            finish_reason: None,
            tool_call_id: None,
            tool_name: Some(tool_name.into()),
            tool_args: None,
            tool_ok: None,
            tool_status: None,
            duration_ms: None,
            output_preview: None,
            evidence_paths: None,
            approval_id: Some(approval_id.into()),
            approval_target: Some(target.into()),
        }
    }

    pub fn edit_proposal(request_id: impl Into<String>, ops_json: impl Into<String>) -> Self {
        Self {
            request_id: request_id.into(),
            kind: "edit_proposal".to_string(),
            text: ops_json.into(),
            finish_reason: None,
            tool_call_id: None,
            tool_name: Some("propose_edits".to_string()),
            tool_args: None,
            tool_ok: None,
            tool_status: None,
            duration_ms: None,
            output_preview: None,
            evidence_paths: None,
            approval_id: None,
            approval_target: None,
        }
    }
}

struct ActiveStream {
    id: u64,
    handle: JoinHandle<()>,
    cancelled: Arc<AtomicBool>,
}

type ApprovalMap = Arc<Mutex<HashMap<String, mpsc::Sender<bool>>>>;

/// Holds the active streaming task handle so an in-flight AI request can be cancelled cleanly.
#[derive(Default)]
pub struct AiState {
    active: Arc<Mutex<Option<ActiveStream>>>,
    next_id: AtomicU64,
    pending_approvals: ApprovalMap,
    next_approval_id: Arc<AtomicU64>,
}

/// Resolves a pending user approval prompt for `fetch_url` or `web_search`.
pub fn resolve_tool_approval(ai_state: &AiState, approval_id: &str, approved: bool) -> bool {
    let sender = ai_state
        .pending_approvals
        .lock()
        .ok()
        .and_then(|mut map| map.remove(approval_id));
    if let Some(tx) = sender {
        tx.send(approved).is_ok()
    } else {
        false
    }
}

fn request_has_note_context(req: &AiChatRequest) -> bool {
    if !req.context_paths.is_empty() {
        return true;
    }
    if req
        .stable_context
        .as_deref()
        .is_some_and(|s| s.contains("Current open note ("))
    {
        return true;
    }
    req.messages
        .iter()
        .any(|m| m.role == "user" && m.content.contains("<context>"))
}

#[allow(clippy::too_many_arguments)]
async fn ask_user_for_web_approval(
    app: &AppHandle,
    request_id: &str,
    pending_approvals: &ApprovalMap,
    next_approval_id: &Arc<AtomicU64>,
    cancelled: &Arc<AtomicBool>,
    tool_name: &str,
    target: &str,
    reason: &str,
) -> bool {
    if cancelled.load(Ordering::SeqCst) {
        return false;
    }
    let approval_id = format!(
        "ap-{}",
        next_approval_id.fetch_add(1, Ordering::Relaxed) + 1
    );
    let (tx, rx) = mpsc::channel::<bool>();
    if let Ok(mut map) = pending_approvals.lock() {
        map.insert(approval_id.clone(), tx);
    } else {
        return false;
    }
    let _ = app.emit(
        "ai-stream",
        AiStreamEvent::approval_request(request_id, &approval_id, tool_name, target, reason),
    );
    let cancelled_bg = Arc::clone(cancelled);
    let decision = tauri::async_runtime::spawn_blocking(move || loop {
        if cancelled_bg.load(Ordering::SeqCst) {
            return false;
        }
        match rx.recv_timeout(Duration::from_millis(150)) {
            Ok(val) => return val,
            Err(mpsc::RecvTimeoutError::Timeout) => continue,
            Err(mpsc::RecvTimeoutError::Disconnected) => return false,
        }
    })
    .await
    .unwrap_or(false);
    if let Ok(mut map) = pending_approvals.lock() {
        map.remove(&approval_id);
    }
    decision
}

impl Drop for AiState {
    fn drop(&mut self) {
        cancel_stream(self);
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct ProviderHttpRequest {
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub body_json: String,
}

/// Builds the provider-specific URL, HTTP headers, and streaming JSON request body.
pub fn build_provider_http_request(
    prefs: &AiPrefs,
    req: &AiChatRequest,
) -> Result<ProviderHttpRequest, String> {
    ProviderConversation::new(prefs, req, req.enable_vault_tools, req.enable_web_search)
        .map(|c| c.to_http_request())
}

/// Extracts a text delta from a single SSE `data:` JSON payload.
pub fn parse_sse_delta(provider: &str, data_line: &str) -> Option<String> {
    let val: Value = serde_json::from_str(data_line).ok()?;
    match provider.trim().to_ascii_lowercase().as_str() {
        "gemini" => {
            let parts = val
                .get("candidates")?
                .get(0)?
                .get("content")?
                .get("parts")?
                .as_array()?;
            let mut out = String::new();
            for p in parts {
                if p.get("thought").and_then(Value::as_bool) == Some(true) {
                    continue;
                }
                if let Some(t) = p.get("text").and_then(Value::as_str) {
                    out.push_str(t);
                }
            }
            if out.is_empty() {
                None
            } else {
                Some(out)
            }
        }
        "anthropic" => {
            if val.get("type").and_then(Value::as_str) != Some("content_block_delta") {
                return None;
            }
            val.get("delta")?
                .get("text")?
                .as_str()
                .map(|s| s.to_string())
                .filter(|s| !s.is_empty())
        }
        _ => {
            let choice = val.get("choices")?.get(0)?;
            let delta_text = choice
                .get("delta")
                .and_then(|d| d.get("content"))
                .and_then(Value::as_str)
                .or_else(|| {
                    choice
                        .get("message")
                        .and_then(|m| m.get("content"))
                        .and_then(Value::as_str)
                })?;
            if delta_text.is_empty() {
                None
            } else {
                Some(delta_text.to_string())
            }
        }
    }
}

/// Extracts a stop/finish reason from a single SSE `data:` JSON payload, if present.
pub fn parse_sse_finish_reason(provider: &str, data_line: &str) -> Option<String> {
    let val: Value = serde_json::from_str(data_line).ok()?;
    let reason = match provider.trim().to_ascii_lowercase().as_str() {
        "gemini" => val
            .get("candidates")?
            .get(0)?
            .get("finishReason")?
            .as_str()
            .filter(|s| *s != "FINISH_REASON_UNSPECIFIED")?,
        "anthropic" => {
            if val.get("type").and_then(Value::as_str) != Some("message_delta") {
                return None;
            }
            val.get("delta")?.get("stop_reason")?.as_str()?
        }
        _ => val.get("choices")?.get(0)?.get("finish_reason")?.as_str()?,
    };
    let trimmed = reason.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

struct StreamClearGuard {
    active: Arc<Mutex<Option<ActiveStream>>>,
    id: u64,
}

impl Drop for StreamClearGuard {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.active.lock() {
            if guard.as_ref().is_some_and(|stream| stream.id == self.id) {
                *guard = None;
            }
        }
    }
}

struct StreamCompletionGuard {
    app: AppHandle,
    request_id: String,
    cancelled: Arc<AtomicBool>,
    finished: bool,
}

impl Drop for StreamCompletionGuard {
    fn drop(&mut self) {
        if !self.finished && !self.cancelled.load(Ordering::SeqCst) {
            let _ = self.app.emit(
                "ai-stream",
                AiStreamEvent::error(&self.request_id, "AI stream worker terminated unexpectedly"),
            );
        }
    }
}

const MAX_HTTP_ERROR_BODY_BYTES: usize = 64 * 1024;
const MAX_SSE_PENDING_BYTES: usize = 2 * 1024 * 1024;
const MAX_RAW_NON_SSE_BYTES: usize = 16 * 1024;

/// Incomplete SSE line plus a scan cursor so each byte is examined once.
struct SsePending {
    buf: Vec<u8>,
    line_start: usize,
    scanned: usize,
}

impl SsePending {
    fn new() -> Self {
        Self {
            buf: Vec::new(),
            line_start: 0,
            scanned: 0,
        }
    }

    fn push_chunk(&mut self, chunk: &[u8]) -> Result<Vec<String>, String> {
        self.buf.extend_from_slice(chunk);
        let mut lines = Vec::new();
        loop {
            if self.scanned >= self.buf.len() {
                break;
            }
            if let Some(rel) = self.buf[self.scanned..].iter().position(|&b| b == b'\n') {
                let end = self.scanned + rel;
                let line_bytes = &self.buf[self.line_start..end];
                let trimmed = line_bytes.strip_suffix(b"\r").unwrap_or(line_bytes);
                lines.push(String::from_utf8_lossy(trimmed).into_owned());
                self.line_start = end + 1;
                self.scanned = self.line_start;
            } else {
                self.scanned = self.buf.len();
                break;
            }
        }
        let incomplete = self.buf.len().saturating_sub(self.line_start);
        if incomplete > MAX_SSE_PENDING_BYTES {
            return Err("SSE protocol error: stream exceeded 2 MiB without a newline".to_string());
        }
        if self.line_start > 0 {
            self.buf.drain(..self.line_start);
            self.scanned = self.scanned.saturating_sub(self.line_start);
            self.line_start = 0;
        }
        Ok(lines)
    }

    fn flush_remainder(&mut self) -> Option<String> {
        if self.line_start >= self.buf.len() {
            self.buf.clear();
            self.line_start = 0;
            self.scanned = 0;
            return None;
        }
        let raw = self.buf.split_off(self.line_start);
        self.buf.clear();
        self.line_start = 0;
        self.scanned = 0;
        if raw.is_empty() {
            return None;
        }
        let trimmed = raw.strip_suffix(b"\n").unwrap_or(&raw);
        let trimmed = trimmed.strip_suffix(b"\r").unwrap_or(trimmed);
        Some(String::from_utf8_lossy(trimmed).into_owned())
    }
}

fn push_raw_non_sse(raw_non_sse: &mut String, line: &str) {
    if raw_non_sse.len() >= MAX_RAW_NON_SSE_BYTES {
        return;
    }
    let sep = usize::from(!raw_non_sse.is_empty());
    let room = MAX_RAW_NON_SSE_BYTES.saturating_sub(raw_non_sse.len());
    if sep >= room {
        return;
    }
    if sep == 1 {
        raw_non_sse.push('\n');
    }
    let budget = room - sep;
    if line.len() <= budget {
        raw_non_sse.push_str(line);
        return;
    }
    let mut end = budget;
    while end > 0 && !line.is_char_boundary(end) {
        end -= 1;
    }
    raw_non_sse.push_str(&line[..end]);
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum StreamCloseClass {
    Cancelled,
    Transport(String),
    Completed {
        finish_reason: Option<String>,
        drop_tool_calls: bool,
    },
}

struct StreamCloseFacts<'a> {
    cancelled: bool,
    transport_error: Option<&'a str>,
    saw_visible_text: bool,
    provider_reason: Option<&'a str>,
    complete_tool_calls: usize,
    truncated_tool_json: bool,
}

fn is_explicit_provider_reason(reason: &str) -> bool {
    matches!(
        reason,
        "stop"
            | "end_turn"
            | "STOP"
            | "tool_calls"
            | "tool_use"
            | "length"
            | "max_tokens"
            | "MAX_TOKENS"
            | "content_filter"
            | "SAFETY"
    )
}

fn classify_stream_close(facts: &StreamCloseFacts<'_>) -> StreamCloseClass {
    if facts.cancelled {
        return StreamCloseClass::Cancelled;
    }
    let explicit = facts
        .provider_reason
        .is_some_and(is_explicit_provider_reason);
    if explicit {
        return StreamCloseClass::Completed {
            finish_reason: facts.provider_reason.map(str::to_string),
            drop_tool_calls: false,
        };
    }
    if facts.truncated_tool_json {
        return StreamCloseClass::Completed {
            finish_reason: Some("stream_interrupted".to_string()),
            drop_tool_calls: true,
        };
    }
    if let Some(msg) = facts.transport_error {
        if !facts.saw_visible_text && facts.complete_tool_calls == 0 {
            return StreamCloseClass::Transport(msg.to_string());
        }
        if facts.saw_visible_text && facts.complete_tool_calls == 0 {
            return StreamCloseClass::Completed {
                finish_reason: Some("stream_interrupted".to_string()),
                drop_tool_calls: false,
            };
        }
        return StreamCloseClass::Completed {
            finish_reason: facts.provider_reason.map(str::to_string),
            drop_tool_calls: false,
        };
    }
    if facts.complete_tool_calls > 0 {
        return StreamCloseClass::Completed {
            finish_reason: None,
            drop_tool_calls: false,
        };
    }
    StreamCloseClass::Completed {
        finish_reason: Some("stream_interrupted".to_string()),
        drop_tool_calls: false,
    }
}

#[allow(clippy::too_many_arguments)]
fn process_sse_line(
    line: &str,
    request_id: &str,
    app: &AppHandle,
    acc: &mut SseTurnAccumulator,
    saw_sse_data: &mut bool,
    emitted_round_delta: &mut bool,
    need_round_separator: &mut bool,
    last_delta_ended_with_nl: &mut bool,
    raw_non_sse: &mut String,
) {
    if let Some(data_raw) = line.strip_prefix("data:") {
        let data = data_raw.trim();
        if data.is_empty() || data == "[DONE]" {
            return;
        }
        *saw_sse_data = true;
        if let Some(delta) = acc.feed_json(data) {
            if *need_round_separator {
                let _ = app.emit("ai-stream", AiStreamEvent::delta(request_id, "\n\n"));
                *need_round_separator = false;
            }
            *emitted_round_delta = true;
            *last_delta_ended_with_nl = delta.ends_with('\n');
            let _ = app.emit("ai-stream", AiStreamEvent::delta(request_id, delta));
        }
    } else if !line.trim().is_empty() {
        push_raw_non_sse(raw_non_sse, line);
    }
}

#[allow(clippy::too_many_arguments)]
async fn execute_http_sse_round(
    client: reqwest::Client,
    http_req: ProviderHttpRequest,
    api_key: String,
    provider: String,
    round: usize,
    request_id: String,
    app: AppHandle,
    cancelled: Arc<AtomicBool>,
    emitted_any_visible_text: Arc<AtomicBool>,
    last_delta_ended_with_nl: Arc<AtomicBool>,
) -> Result<SseTurnOutput, RoundHttpError> {
    let req_builder = apply_headers(client.post(&http_req.url), &http_req.headers)
        .map_err(|e| RoundHttpError::Transport(sanitize_error_text(&e, &api_key)))?
        .body(http_req.body_json);

    let mut resp = req_builder.send().await.map_err(|err| {
        RoundHttpError::Transport(sanitize_error_text(&err.to_string(), &api_key))
    })?;

    let status = resp.status().as_u16();
    if status >= 400 {
        let err_body = read_body_prefix(&mut resp, MAX_HTTP_ERROR_BODY_BYTES).await;
        let display_message = sanitize_error_text(&extract_http_error_message(&err_body), &api_key);
        return Err(RoundHttpError::HttpStatus {
            status,
            raw_body: err_body,
            display_message,
        });
    }

    let mut acc = SseTurnAccumulator::new(&provider, round);
    let mut pending = SsePending::new();
    let mut saw_sse_data = false;
    let mut emitted_round_delta = false;
    let mut need_round_separator = round > 0
        && emitted_any_visible_text.load(Ordering::Relaxed)
        && !last_delta_ended_with_nl.load(Ordering::Relaxed);
    let mut last_nl = last_delta_ended_with_nl.load(Ordering::Relaxed);
    let mut raw_non_sse = String::new();
    let mut transport_error: Option<String> = None;

    loop {
        if cancelled.load(Ordering::SeqCst) {
            break;
        }
        match resp.chunk().await {
            Ok(Some(chunk)) => match pending.push_chunk(chunk.as_ref()) {
                Ok(lines) => {
                    for line in lines {
                        process_sse_line(
                            &line,
                            &request_id,
                            &app,
                            &mut acc,
                            &mut saw_sse_data,
                            &mut emitted_round_delta,
                            &mut need_round_separator,
                            &mut last_nl,
                            &mut raw_non_sse,
                        );
                    }
                }
                Err(protocol) => {
                    if cancelled.load(Ordering::SeqCst) {
                        return Ok(acc.finish());
                    }
                    return Err(RoundHttpError::Transport(sanitize_error_text(
                        &protocol, &api_key,
                    )));
                }
            },
            Ok(None) => break,
            Err(err) => {
                if cancelled.load(Ordering::SeqCst) {
                    break;
                }
                transport_error = Some(sanitize_error_text(&err.to_string(), &api_key));
                break;
            }
        }
    }

    if cancelled.load(Ordering::SeqCst) {
        return Ok(acc.finish());
    }

    if let Some(line) = pending.flush_remainder() {
        process_sse_line(
            &line,
            &request_id,
            &app,
            &mut acc,
            &mut saw_sse_data,
            &mut emitted_round_delta,
            &mut need_round_separator,
            &mut last_nl,
            &mut raw_non_sse,
        );
    }

    if !saw_sse_data && !raw_non_sse.trim().is_empty() {
        if let Some(fallback_text) = acc.feed_json(&raw_non_sse) {
            if need_round_separator {
                let _ = app.emit("ai-stream", AiStreamEvent::delta(&request_id, "\n\n"));
            }
            emitted_round_delta = true;
            last_nl = fallback_text.ends_with('\n');
            let _ = app.emit(
                "ai-stream",
                AiStreamEvent::delta(&request_id, fallback_text),
            );
        }
    }

    if emitted_round_delta {
        emitted_any_visible_text.store(true, Ordering::Relaxed);
        last_delta_ended_with_nl.store(last_nl, Ordering::Relaxed);
    }

    let truncated_tool_json = acc.has_truncated_tool_json();
    let mut output = acc.finish();
    let complete_tool_calls = output
        .tool_calls
        .iter()
        .filter(|call| call.args_parse_error.is_none())
        .count();
    let class = classify_stream_close(&StreamCloseFacts {
        cancelled: false,
        transport_error: transport_error.as_deref(),
        saw_visible_text: emitted_round_delta,
        provider_reason: output.finish_reason.as_deref(),
        complete_tool_calls,
        truncated_tool_json,
    });
    match class {
        StreamCloseClass::Cancelled => Ok(output),
        StreamCloseClass::Transport(msg) => Err(RoundHttpError::Transport(msg)),
        StreamCloseClass::Completed {
            finish_reason,
            drop_tool_calls,
        } => {
            output.finish_reason = finish_reason;
            if drop_tool_calls {
                output.tool_calls.clear();
            }
            Ok(output)
        }
    }
}

async fn read_body_prefix(resp: &mut reqwest::Response, cap: usize) -> String {
    let mut buf = Vec::new();
    while buf.len() < cap {
        match resp.chunk().await {
            Ok(Some(chunk)) => {
                let room = cap - buf.len();
                if chunk.len() <= room {
                    buf.extend_from_slice(&chunk);
                } else {
                    buf.extend_from_slice(&chunk[..room]);
                    break;
                }
            }
            _ => break,
        }
    }
    String::from_utf8_lossy(&buf).into_owned()
}

/// Starts a background streaming chat request using native Rust HTTP/TLS (`reqwest`),
/// optionally running the bounded in-process read-only Vault Tools agent loop.
pub fn start_chat_stream(
    app: AppHandle,
    ai_state: &AiState,
    req: &AiChatRequest,
    vault_root: Option<PathBuf>,
) -> Result<(), String> {
    cancel_stream(ai_state);

    let prefs = load_ai_prefs();
    let api_key = prefs.api_key.clone();
    let vault_tools_enabled = req.enable_vault_tools && vault_root.is_some();
    let web_search_enabled = req.enable_web_search;
    let open_note_snapshot = req.open_note.clone().map(Arc::new);
    let open_note_tools_enabled = req.enable_vault_tools && open_note_snapshot.is_some();
    let any_tools_enabled = vault_tools_enabled || web_search_enabled || open_note_tools_enabled;
    let mut conversation = ProviderConversation::new_with_open_note(
        &prefs,
        req,
        vault_tools_enabled,
        web_search_enabled,
        open_note_tools_enabled,
    )?;
    let propose_edits_error_count = Arc::new(AtomicU64::new(0));
    let provider = prefs.provider.clone();
    let request_id = req.request_id.clone();
    let initial_context_paths = req.context_paths.clone();
    let user_typed_urls = Arc::new(super::web_search::extract_user_typed_urls(&req.messages));
    let session_approved_urls = Arc::new(Mutex::new(HashSet::<String>::new()));
    let note_text_in_conversation = Arc::new(AtomicBool::new(request_has_note_context(req)));
    let pending_approvals_for_task = Arc::clone(&ai_state.pending_approvals);
    let next_approval_id_for_task = Arc::clone(&ai_state.next_approval_id);

    let client = build_streaming_http_client(Duration::from_secs(20), Duration::from_secs(120))?;

    let stream_id = ai_state.next_id.fetch_add(1, Ordering::Relaxed) + 1;
    let cancelled = Arc::new(AtomicBool::new(false));
    let cancelled_task = Arc::clone(&cancelled);
    let active_for_guard = Arc::clone(&ai_state.active);

    let mut guard = ai_state
        .active
        .lock()
        .map_err(|_| "AI stream state lock poisoned".to_string())?;

    let handle = tauri::async_runtime::spawn(async move {
        let _stream_guard = StreamClearGuard {
            active: active_for_guard,
            id: stream_id,
        };
        let mut completion_guard = StreamCompletionGuard {
            app: app.clone(),
            request_id: request_id.clone(),
            cancelled: Arc::clone(&cancelled_task),
            finished: false,
        };

        let emitted_any_visible_text = Arc::new(AtomicBool::new(false));
        let last_delta_ended_with_nl = Arc::new(AtomicBool::new(false));

        super::tools::run_tool_agent_loop_with_context(
            &request_id,
            &mut conversation,
            any_tools_enabled,
            &initial_context_paths,
            &cancelled_task,
            |round, http_req| {
                execute_http_sse_round(
                    client.clone(),
                    http_req,
                    api_key.clone(),
                    provider.clone(),
                    round,
                    request_id.clone(),
                    app.clone(),
                    Arc::clone(&cancelled_task),
                    Arc::clone(&emitted_any_visible_text),
                    Arc::clone(&last_delta_ended_with_nl),
                )
            },
            |tool_name, tool_args| {
                let root = vault_root.clone();
                let prefs_for_tools = prefs.clone();
                let cancelled_for_tools = Arc::clone(&cancelled_task);
                let app_for_tools = app.clone();
                let req_id_for_tools = request_id.clone();
                let user_urls = Arc::clone(&user_typed_urls);
                let session_approved = Arc::clone(&session_approved_urls);
                let note_in_conv = Arc::clone(&note_text_in_conversation);
                let approvals_map = Arc::clone(&pending_approvals_for_task);
                let approval_seq = Arc::clone(&next_approval_id_for_task);
                let open_note_snap = open_note_snapshot.clone();
                let edits_err_cnt = Arc::clone(&propose_edits_error_count);
                async move {
                    if tool_name == "read_open_note" {
                        let started = Instant::now();
                        let Some(ref snap) = open_note_snap else {
                            return (Err("No open note snapshot is available.".to_string()), 0);
                        };
                        let res = super::open_note_tools::execute_read_open_note(snap, &tool_args);
                        if res.is_ok() {
                            note_in_conv.store(true, Ordering::SeqCst);
                        }
                        return (res, started.elapsed().as_millis() as u64);
                    }
                    if tool_name == "propose_edits" {
                        let started = Instant::now();
                        let Some(ref snap) = open_note_snap else {
                            return (Err("No open note is currently open.".to_string()), 0);
                        };
                        match super::open_note_tools::validate_propose_edits(snap, &tool_args) {
                            Ok(ops_json) => {
                                let _ = app_for_tools.emit(
                                    "ai-stream",
                                    AiStreamEvent::edit_proposal(&req_id_for_tools, ops_json),
                                );
                                return (
                                    Ok("Edit proposal sent to user for review. Nothing has been modified yet; wait for the user to click Accept.".to_string()),
                                    started.elapsed().as_millis() as u64,
                                );
                            }
                            Err(err) => {
                                let n = edits_err_cnt.fetch_add(1, Ordering::SeqCst) + 1;
                                let msg = if n >= 2 {
                                    format!("{err}\n[Retry limit reached: do not call propose_edits again for this turn. Explain the problem to the user.]")
                                } else {
                                    format!("{err}\n[You may fix the edit arguments and call propose_edits once more.]")
                                };
                                return (Err(msg), started.elapsed().as_millis() as u64);
                            }
                        }
                    }
                    if tool_name == "web_search" {
                        if !web_search_enabled {
                            return (
                                Err("Web Search is disabled for this request".to_string()),
                                0,
                            );
                        }
                        let query = tool_args
                            .get("query")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .trim()
                            .to_string();
                        let started = Instant::now();
                        let has_note = note_in_conv.load(Ordering::SeqCst);
                        let res = super::web_search::authorize_web_search_call(
                            &query,
                            has_note,
                            |q| {
                                let app_c = app_for_tools.clone();
                                let rid_c = req_id_for_tools.clone();
                                let map_c = Arc::clone(&approvals_map);
                                let seq_c = Arc::clone(&approval_seq);
                                let can_c = Arc::clone(&cancelled_for_tools);
                                async move {
                                    ask_user_for_web_approval(
                                        &app_c,
                                        &rid_c,
                                        &map_c,
                                        &seq_c,
                                        &can_c,
                                        "web_search",
                                        &q,
                                        "Your notes are in this chat. Allow sending this web search query?",
                                    )
                                    .await
                                }
                            },
                            || {
                                super::web_search::execute_web_search(
                                    &prefs_for_tools,
                                    &tool_args,
                                    &cancelled_for_tools,
                                )
                            },
                        )
                        .await;
                        return (res, started.elapsed().as_millis() as u64);
                    }
                    if tool_name == "fetch_url" {
                        if !web_search_enabled {
                            return (
                                Err("Web Search is disabled for this request".to_string()),
                                0,
                            );
                        }
                        let Some(url) = tool_args
                            .get("url")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                        else {
                            return (
                                Err("Missing required non-empty string argument: url".to_string()),
                                0,
                            );
                        };
                        let started = Instant::now();
                        let res = super::web_search::authorize_fetch_url_call(
                            url,
                            &user_urls,
                            &session_approved,
                            |target_url| {
                                let app_c = app_for_tools.clone();
                                let rid_c = req_id_for_tools.clone();
                                let map_c = Arc::clone(&approvals_map);
                                let seq_c = Arc::clone(&approval_seq);
                                let can_c = Arc::clone(&cancelled_for_tools);
                                async move {
                                    ask_user_for_web_approval(
                                        &app_c,
                                        &rid_c,
                                        &map_c,
                                        &seq_c,
                                        &can_c,
                                        "fetch_url",
                                        &target_url,
                                        "Allow Frobbly to open this web address?",
                                    )
                                    .await
                                }
                            },
                            |approved_url| {
                                let app_r = app_for_tools.clone();
                                let rid_r = req_id_for_tools.clone();
                                let map_r = Arc::clone(&approvals_map);
                                let seq_r = Arc::clone(&approval_seq);
                                let can_r = Arc::clone(&cancelled_for_tools);
                                let can_r_cb = Arc::clone(&can_r);
                                let sess_r = Arc::clone(&session_approved);
                                async move {
                                    super::web_search::execute_fetch_url_with_approval(
                                        &approved_url,
                                        &can_r,
                                        move |redir_url| {
                                            let app_c = app_r.clone();
                                            let rid_c = rid_r.clone();
                                            let map_c = Arc::clone(&map_r);
                                            let seq_c = Arc::clone(&seq_r);
                                            let can_c = Arc::clone(&can_r_cb);
                                            let sess_c = Arc::clone(&sess_r);
                                            async move {
                                                if sess_c
                                                    .lock()
                                                    .ok()
                                                    .is_some_and(|s| s.contains(&redir_url))
                                                {
                                                    return true;
                                                }
                                                let ok = ask_user_for_web_approval(
                                                    &app_c,
                                                    &rid_c,
                                                    &map_c,
                                                    &seq_c,
                                                    &can_c,
                                                    "fetch_url",
                                                    &redir_url,
                                                    "This link redirects to another site. Allow opening it?",
                                                )
                                                .await;
                                                if ok {
                                                    if let Ok(mut s) = sess_c.lock() {
                                                        s.insert(redir_url);
                                                    }
                                                }
                                                ok
                                            }
                                        },
                                    )
                                    .await
                                }
                            },
                        )
                        .await;
                        return (res, started.elapsed().as_millis() as u64);
                    }
                    if !vault_tools_enabled {
                        return (
                            Err("Vault Tools are disabled or no folder is open".to_string()),
                            0,
                        );
                    }
                    let Some(root_path) = root else {
                        return (Err("No folder is currently open".to_string()), 0);
                    };
                    let started = Instant::now();
                    let outcome = tauri::async_runtime::spawn_blocking(move || {
                        crate::mcp::execute_read_only_tool(&root_path, &tool_name, &tool_args)
                    })
                    .await;
                    let duration_ms = started.elapsed().as_millis() as u64;
                    match outcome {
                        Ok(res) => {
                            if res.is_ok() {
                                note_in_conv.store(true, Ordering::SeqCst);
                            }
                            (res, duration_ms)
                        }
                        Err(e) => (Err(format!("Tool worker panicked: {e}")), duration_ms),
                    }
                }
            },
            |event| {
                let _ = app.emit("ai-stream", event);
            },
        )
        .await;

        completion_guard.finished = true;
    });

    install_active_stream(
        &mut guard,
        ActiveStream {
            id: stream_id,
            handle,
            cancelled,
        },
    );

    Ok(())
}

fn install_active_stream(slot: &mut Option<ActiveStream>, stream: ActiveStream) {
    if let Some(prev) = slot.replace(stream) {
        prev.cancelled.store(true, Ordering::SeqCst);
        prev.handle.abort();
    }
}

/// Cancels any active streaming AI request.
pub fn cancel_stream(ai_state: &AiState) {
    if let Ok(mut guard) = ai_state.active.lock() {
        if let Some(stream) = guard.take() {
            stream.cancelled.store(true, Ordering::SeqCst);
            stream.handle.abort();
        }
    }
    if let Ok(mut map) = ai_state.pending_approvals.lock() {
        for (_, tx) in map.drain() {
            let _ = tx.send(false);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn provider_request_builders_and_sse_parsers_work() {
        let req = AiChatRequest {
            request_id: "r-1".into(),
            system_prompt: "Be concise".into(),
            stable_context: None,
            messages: vec![AiChatMessage {
                role: "user".into(),
                content: "Hi".into(),
            }],
            enable_vault_tools: false,
            enable_web_search: false,
            context_paths: Vec::new(),
            open_note: None,
        };

        // OpenAI
        let openai_prefs = AiPrefs {
            provider: "openai".into(),
            api_key: "sk-openai".into(),
            base_url: "https://api.openai.com/v1/chat/completions".into(),
            model: "gpt-4o-mini".into(),
            ..AiPrefs::default()
        };
        let built_oa = build_provider_http_request(&openai_prefs, &req).unwrap();
        assert_eq!(built_oa.url, "https://api.openai.com/v1/chat/completions");
        assert!(built_oa
            .headers
            .iter()
            .any(|(k, v)| k == "Authorization" && v == "Bearer sk-openai"));
        assert_eq!(
            parse_sse_delta("openai", r#"{"choices":[{"delta":{"content":"Hello"}}]}"#),
            Some("Hello".to_string())
        );

        // Gemini
        let gem_prefs = AiPrefs {
            provider: "gemini".into(),
            api_key: "AIzaTest".into(),
            base_url: "https://generativelanguage.googleapis.com/v1beta".into(),
            model: "gemini-2.5-flash".into(),
            ..AiPrefs::default()
        };
        let built_gem = build_provider_http_request(&gem_prefs, &req).unwrap();
        assert_eq!(
            built_gem.url,
            "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse"
        );
        assert!(built_gem
            .headers
            .iter()
            .any(|(k, v)| k == "x-goog-api-key" && v == "AIzaTest"));
        assert_eq!(
            parse_sse_delta(
                "gemini",
                r#"{"candidates":[{"content":{"parts":[{"text":"World"}]}}]}"#
            ),
            Some("World".to_string())
        );
        // Thought parts from Gemini thinking models should not leak into visible text deltas
        assert_eq!(
            parse_sse_delta(
                "gemini",
                r#"{"candidates":[{"content":{"parts":[{"text":"internal","thought":true},{"text":"Visible"}]}}]}"#
            ),
            Some("Visible".to_string())
        );

        // Anthropic
        let ant_prefs = AiPrefs {
            provider: "anthropic".into(),
            api_key: "sk-ant-1".into(),
            base_url: "https://api.anthropic.com/v1/messages".into(),
            model: "claude-3-5-sonnet-latest".into(),
            ..AiPrefs::default()
        };
        let built_ant = build_provider_http_request(&ant_prefs, &req).unwrap();
        assert!(built_ant
            .headers
            .iter()
            .any(|(k, v)| k == "x-api-key" && v == "sk-ant-1"));
        assert_eq!(
            parse_sse_delta(
                "anthropic",
                r#"{"type":"content_block_delta","delta":{"text":"Claude"}}"#
            ),
            Some("Claude".to_string())
        );
    }

    #[test]
    fn extract_http_error_message_reads_nested_json() {
        let body = r#"{"error":{"message":"Invalid API key provided"}}"#;
        assert_eq!(extract_http_error_message(body), "Invalid API key provided");
    }

    #[test]
    fn prompt_caching_split_role_coalescing_and_anthropic_max_tokens_work() {
        let req = AiChatRequest {
            request_id: "r-cache".into(),
            system_prompt: "Static instructions".into(),
            stable_context: Some("Current open note (hero.md):\n[b-1] TEXT (1): Hello".into()),
            messages: vec![
                AiChatMessage {
                    role: "user".into(),
                    content: "First".into(),
                },
                AiChatMessage {
                    role: "user".into(),
                    content: "Second".into(),
                },
                AiChatMessage {
                    role: "assistant".into(),
                    content: "Reply".into(),
                },
            ],
            enable_vault_tools: false,
            enable_web_search: false,
            context_paths: Vec::new(),
            open_note: None,
        };

        // Anthropic: 2 ephemeral cache blocks, 8192 max_tokens for modern model, coalesced roles
        let ant_modern = AiPrefs {
            provider: "anthropic".into(),
            api_key: "sk-ant".into(),
            base_url: String::new(),
            model: "claude-sonnet-4-5".into(),
            ..AiPrefs::default()
        };
        let built_ant = build_provider_http_request(&ant_modern, &req).unwrap();
        let ant_json: Value = serde_json::from_str(&built_ant.body_json).unwrap();
        assert_eq!(ant_json["max_tokens"], 8192);
        let sys_arr = ant_json["system"].as_array().unwrap();
        assert_eq!(sys_arr.len(), 2);
        assert_eq!(sys_arr[0]["text"], "Static instructions");
        assert_eq!(sys_arr[0]["cache_control"]["type"], "ephemeral");
        assert_eq!(
            sys_arr[1]["text"],
            "Current open note (hero.md):\n[b-1] TEXT (1): Hello"
        );
        assert_eq!(sys_arr[1]["cache_control"]["type"], "ephemeral");
        let ant_msgs = ant_json["messages"].as_array().unwrap();
        assert_eq!(ant_msgs.len(), 2);
        assert_eq!(ant_msgs[0]["role"], "user");
        assert_eq!(ant_msgs[0]["content"], "First\n\nSecond");
        assert_eq!(ant_msgs[1]["role"], "assistant");

        // Legacy Claude 3.0 retains 4096 max_tokens
        let ant_legacy = AiPrefs {
            model: "claude-3-haiku-20240307".into(),
            ..ant_modern
        };
        let built_legacy = build_provider_http_request(&ant_legacy, &req).unwrap();
        let legacy_json: Value = serde_json::from_str(&built_legacy.body_json).unwrap();
        assert_eq!(legacy_json["max_tokens"], 4096);

        // Gemini: 2 system_instruction parts and coalesced user turns
        let gem_prefs = AiPrefs {
            provider: "gemini".into(),
            api_key: "AIzaTest".into(),
            base_url: String::new(),
            model: "gemini-2.5-flash".into(),
            ..AiPrefs::default()
        };
        let built_gem = build_provider_http_request(&gem_prefs, &req).unwrap();
        let gem_json: Value = serde_json::from_str(&built_gem.body_json).unwrap();
        let gem_parts = gem_json["system_instruction"]["parts"].as_array().unwrap();
        assert_eq!(gem_parts.len(), 2);
        assert_eq!(gem_parts[0]["text"], "Static instructions");
        assert_eq!(
            gem_parts[1]["text"],
            "Current open note (hero.md):\n[b-1] TEXT (1): Hello"
        );
        let gem_contents = gem_json["contents"].as_array().unwrap();
        assert_eq!(gem_contents.len(), 2);
        assert_eq!(gem_contents[0]["role"], "user");
        assert_eq!(gem_contents[0]["parts"][0]["text"], "First\n\nSecond");
        assert_eq!(gem_contents[1]["role"], "model");

        // OpenAI: combined leading system message preserving static prefix first
        let oa_prefs = AiPrefs {
            provider: "openai".into(),
            api_key: "sk-oa".into(),
            base_url: String::new(),
            model: "gpt-4o-mini".into(),
            ..AiPrefs::default()
        };
        let built_oa = build_provider_http_request(&oa_prefs, &req).unwrap();
        let oa_json: Value = serde_json::from_str(&built_oa.body_json).unwrap();
        let oa_msgs = oa_json["messages"].as_array().unwrap();
        assert_eq!(oa_msgs[0]["role"], "system");
        let sys_str = oa_msgs[0]["content"].as_str().unwrap();
        assert!(sys_str.starts_with("Static instructions\n\n================\n\nCurrent open note"));
    }

    #[test]
    fn parse_sse_finish_reason_handles_all_providers() {
        assert_eq!(
            parse_sse_finish_reason(
                "openai",
                r#"{"choices":[{"delta":{},"finish_reason":"length"}]}"#
            ),
            Some("length".to_string())
        );
        assert_eq!(
            parse_sse_finish_reason(
                "openai",
                r#"{"choices":[{"delta":{"content":"hi"},"finish_reason":null}]}"#
            ),
            None
        );
        assert_eq!(
            parse_sse_finish_reason(
                "gemini",
                r#"{"candidates":[{"finishReason":"MAX_TOKENS"}]}"#
            ),
            Some("MAX_TOKENS".to_string())
        );
        assert_eq!(
            parse_sse_finish_reason(
                "gemini",
                r#"{"candidates":[{"finishReason":"FINISH_REASON_UNSPECIFIED"}]}"#
            ),
            None
        );
        assert_eq!(
            parse_sse_finish_reason(
                "anthropic",
                r#"{"type":"message_delta","delta":{"stop_reason":"max_tokens"}}"#
            ),
            Some("max_tokens".to_string())
        );
        assert_eq!(
            parse_sse_finish_reason(
                "anthropic",
                r#"{"type":"content_block_delta","delta":{"text":"hi"}}"#
            ),
            None
        );
    }

    #[test]
    fn sse_chunk_framing_handles_split_crlf_utf8_and_trailing_lines() {
        let mut pending = SsePending::new();
        let emoji_bytes = "\u{1F680}\u{65E5}\u{672C}\u{8A9E}".as_bytes();
        let mut part1 = b"data: {\"text\":\"hi ".to_vec();
        part1.extend_from_slice(&emoji_bytes[..2]);

        let lines1 = pending.push_chunk(&part1).unwrap();
        assert!(lines1.is_empty());

        let mut part2 = emoji_bytes[2..].to_vec();
        part2.extend_from_slice(b"\"}\r\ndata: [DONE]\r\n{\"fallback\":true");
        let lines2 = pending.push_chunk(&part2).unwrap();
        assert_eq!(
            lines2,
            vec![
                "data: {\"text\":\"hi \u{1F680}\u{65E5}\u{672C}\u{8A9E}\"}".to_string(),
                "data: [DONE]".to_string(),
            ]
        );

        let rem = pending.flush_remainder();
        assert_eq!(rem.as_deref(), Some("{\"fallback\":true"));
        assert!(pending.flush_remainder().is_none());
    }

    #[test]
    fn stream_close_table_matches_cutoff_rules() {
        let interrupted = StreamCloseClass::Completed {
            finish_reason: Some("stream_interrupted".to_string()),
            drop_tool_calls: false,
        };
        let interrupted_drop = StreamCloseClass::Completed {
            finish_reason: Some("stream_interrupted".to_string()),
            drop_tool_calls: true,
        };

        assert_eq!(
            classify_stream_close(&StreamCloseFacts {
                cancelled: true,
                transport_error: Some("reset"),
                saw_visible_text: true,
                provider_reason: None,
                complete_tool_calls: 0,
                truncated_tool_json: true,
            }),
            StreamCloseClass::Cancelled
        );
        assert_eq!(
            classify_stream_close(&StreamCloseFacts {
                cancelled: false,
                transport_error: Some("reset"),
                saw_visible_text: false,
                provider_reason: None,
                complete_tool_calls: 0,
                truncated_tool_json: false,
            }),
            StreamCloseClass::Transport("reset".to_string())
        );
        assert_eq!(
            classify_stream_close(&StreamCloseFacts {
                cancelled: false,
                transport_error: Some("reset"),
                saw_visible_text: true,
                provider_reason: None,
                complete_tool_calls: 0,
                truncated_tool_json: false,
            }),
            interrupted
        );
        assert_eq!(
            classify_stream_close(&StreamCloseFacts {
                cancelled: false,
                transport_error: None,
                saw_visible_text: true,
                provider_reason: None,
                complete_tool_calls: 0,
                truncated_tool_json: false,
            }),
            interrupted
        );
        assert_eq!(
            classify_stream_close(&StreamCloseFacts {
                cancelled: false,
                transport_error: None,
                saw_visible_text: false,
                provider_reason: None,
                complete_tool_calls: 0,
                truncated_tool_json: false,
            }),
            interrupted
        );
        assert_eq!(
            classify_stream_close(&StreamCloseFacts {
                cancelled: false,
                transport_error: None,
                saw_visible_text: false,
                provider_reason: Some("stop"),
                complete_tool_calls: 0,
                truncated_tool_json: false,
            }),
            StreamCloseClass::Completed {
                finish_reason: Some("stop".to_string()),
                drop_tool_calls: false,
            }
        );
        assert_eq!(
            classify_stream_close(&StreamCloseFacts {
                cancelled: false,
                transport_error: Some("reset"),
                saw_visible_text: true,
                provider_reason: None,
                complete_tool_calls: 1,
                truncated_tool_json: true,
            }),
            interrupted_drop
        );
        assert_eq!(
            classify_stream_close(&StreamCloseFacts {
                cancelled: false,
                transport_error: None,
                saw_visible_text: false,
                provider_reason: None,
                complete_tool_calls: 1,
                truncated_tool_json: false,
            }),
            StreamCloseClass::Completed {
                finish_reason: None,
                drop_tool_calls: false,
            }
        );
    }

    #[test]
    fn oversized_sse_line_returns_protocol_error_without_growing_forever() {
        let mut pending = SsePending::new();
        let chunk = vec![b'a'; MAX_SSE_PENDING_BYTES + 1];
        let err = pending.push_chunk(&chunk).unwrap_err();
        assert!(err.contains("2 MiB"));
        assert!(pending.buf.len() <= MAX_SSE_PENDING_BYTES + 1);
    }

    #[test]
    fn raw_non_sse_cap_applies_to_a_single_long_line() {
        let mut raw = String::new();
        let long = "x".repeat(20_000);
        push_raw_non_sse(&mut raw, &long);
        assert_eq!(raw.len(), MAX_RAW_NON_SSE_BYTES);
    }

    #[test]
    fn displaced_stream_is_cancelled_and_aborted() {
        let dropped = Arc::new(AtomicBool::new(false));
        let first_cancelled = Arc::new(AtomicBool::new(false));
        let mut slot = None;
        struct PendingFlag(Arc<AtomicBool>);
        impl Drop for PendingFlag {
            fn drop(&mut self) {
                self.0.store(true, Ordering::SeqCst);
            }
        }
        impl std::future::Future for PendingFlag {
            type Output = ();
            fn poll(
                self: std::pin::Pin<&mut Self>,
                _cx: &mut std::task::Context<'_>,
            ) -> std::task::Poll<()> {
                std::task::Poll::Pending
            }
        }
        let handle = tauri::async_runtime::spawn(PendingFlag(Arc::clone(&dropped)));
        install_active_stream(
            &mut slot,
            ActiveStream {
                id: 1,
                handle,
                cancelled: Arc::clone(&first_cancelled),
            },
        );
        let second_cancelled = Arc::new(AtomicBool::new(false));
        let second = tauri::async_runtime::spawn(async { std::future::pending::<()>().await });
        install_active_stream(
            &mut slot,
            ActiveStream {
                id: 2,
                handle: second,
                cancelled: Arc::clone(&second_cancelled),
            },
        );
        assert!(first_cancelled.load(Ordering::SeqCst));
        assert!(!second_cancelled.load(Ordering::SeqCst));
        assert!(slot.as_ref().is_some_and(|s| s.id == 2));
        for _ in 0..100 {
            if dropped.load(Ordering::SeqCst) {
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(dropped.load(Ordering::SeqCst));
        if let Some(stream) = slot.take() {
            stream.cancelled.store(true, Ordering::SeqCst);
            stream.handle.abort();
        }
    }
}
