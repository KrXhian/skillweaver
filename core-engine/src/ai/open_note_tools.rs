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

//! In-app open-note reading (`read_open_note`) and validated edit proposal (`propose_edits`) tools.
//! These tools are strictly for the desktop AI sidebar and are never exposed to `--mcp`.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

const DEFAULT_READ_LIMIT: usize = 250;
const MAX_READ_LIMIT: usize = 500;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct OpenNoteBlock {
    pub id: String,
    #[serde(default)]
    pub block_id: Option<String>,
    #[serde(rename = "type", default)]
    pub block_type: String,
    #[serde(default)]
    pub content: Option<String>,
    #[serde(default)]
    pub raw: Option<String>,
    #[serde(default)]
    pub level: Option<u8>,
    #[serde(default)]
    pub checked: Option<bool>,
    #[serde(default)]
    pub language: Option<String>,
    #[serde(default)]
    pub rows: Option<Vec<Vec<String>>>,
    #[serde(default)]
    pub alignments: Option<Vec<String>>,
    #[serde(default)]
    pub src: Option<String>,
    #[serde(default)]
    pub alt: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct OpenNoteSnapshot {
    pub rel_path: String,
    pub blocks: Vec<OpenNoteBlock>,
}

impl OpenNoteBlock {
    pub fn ref_tag(&self) -> String {
        if let Some(bid) = self.block_id.as_deref().filter(|s| !s.is_empty()) {
            format!("^{bid}")
        } else {
            self.id.clone()
        }
    }

    pub fn compare_text(&self) -> String {
        match self.block_type.as_str() {
            "frontmatter" | "raw_markdown" => self.raw.clone().unwrap_or_default(),
            "table" => self
                .rows
                .as_ref()
                .map(|rows| {
                    rows.iter()
                        .map(|r| r.join(" | "))
                        .collect::<Vec<_>>()
                        .join("\n")
                })
                .unwrap_or_default(),
            "divider" => "---".to_string(),
            "image" => self.alt.clone().unwrap_or_default(),
            _ => self.content.clone().unwrap_or_default(),
        }
    }

    fn format_line(&self, idx: usize) -> String {
        let tag = self.ref_tag();
        match self.block_type.as_str() {
            "heading" => format!(
                "[{tag}] H{}: {}",
                self.level.unwrap_or(1),
                self.compare_text()
            ),
            "bullet_list" => format!("[{tag}] BULLET: - {}", self.compare_text()),
            "numbered_list" => format!("[{tag}] NUMBERED: 1. {}", self.compare_text()),
            "todo" => {
                let mark = if self.checked.unwrap_or(false) {
                    "x"
                } else {
                    " "
                };
                format!("[{tag}] TODO [{mark}]: {}", self.compare_text())
            }
            "quote" => format!("[{tag}] QUOTE: > {}", self.compare_text()),
            "divider" => format!("[{tag}] DIVIDER: ---"),
            "code" => format!(
                "[{tag}] CODE ({}):\n{}",
                self.language.as_deref().unwrap_or("text"),
                self.compare_text()
            ),
            "math" => format!("[{tag}] MATH: $${}$$", self.compare_text()),
            "image" => format!(
                "[{tag}] IMAGE: ![{}]({})",
                self.alt.as_deref().unwrap_or(""),
                self.src.as_deref().unwrap_or("")
            ),
            "table" => format!("[{tag}] TABLE:\n{}", self.compare_text()),
            "frontmatter" => format!("[{tag}] FRONTMATTER:\n{}", self.compare_text()),
            "raw_markdown" => format!("[{tag}] RAW:\n{}", self.compare_text()),
            _ => format!("[{tag}] TEXT ({}): {}", idx + 1, self.compare_text()),
        }
    }
}

pub fn strip_block_id_brackets(raw: &str) -> String {
    let mut s = raw.trim();
    if let Some(inner) = s.strip_prefix('[').and_then(|t| t.strip_suffix(']')) {
        s = inner.trim();
    }
    s.to_string()
}

fn find_block_index(blocks: &[OpenNoteBlock], raw_id: &str) -> Option<usize> {
    let clean = strip_block_id_brackets(raw_id);
    if clean.is_empty() {
        return None;
    }
    let stripped = clean.strip_prefix('^').unwrap_or(&clean);
    blocks
        .iter()
        .position(|b| b.id == clean || b.block_id.as_deref() == Some(stripped))
}

fn resolve_target_with_text(
    blocks: &[OpenNoteBlock],
    raw_id: &str,
    original_text: Option<&str>,
    require_original: bool,
    op_name: &str,
) -> Result<(usize, String), String> {
    let id_idx = find_block_index(blocks, raw_id);
    let orig = original_text.map(str::to_string);

    if let Some(ref want) = orig {
        let want_trimmed = want.trim();
        if let Some(idx) = id_idx {
            let actual = blocks[idx].compare_text();
            if actual == *want || (!want_trimmed.is_empty() && actual.trim() == want_trimmed) {
                return Ok((idx, blocks[idx].id.clone()));
            }
        }
        // Fallback: if original_text matches EXACTLY one block in the note, relocate cleanly.
        let exact: Vec<usize> = blocks
            .iter()
            .enumerate()
            .filter(|(_, b)| b.compare_text() == *want)
            .map(|(i, _)| i)
            .collect();
        if exact.len() == 1 {
            let idx = exact[0];
            return Ok((idx, blocks[idx].id.clone()));
        }
        if exact.len() > 1 {
            return Err(format!(
                "{op_name} refused: original_text matched {} different lines, so target \"{raw_id}\" is ambiguous. Call read_open_note to get the exact block_id.",
                exact.len()
            ));
        }
        if !want_trimmed.is_empty() {
            let trimmed: Vec<usize> = blocks
                .iter()
                .enumerate()
                .filter(|(_, b)| b.compare_text().trim() == want_trimmed)
                .map(|(i, _)| i)
                .collect();
            if trimmed.len() == 1 {
                let idx = trimmed[0];
                return Ok((idx, blocks[idx].id.clone()));
            }
            if trimmed.len() > 1 {
                return Err(format!(
                    "{op_name} refused: original_text matched {} different lines, so target \"{raw_id}\" is ambiguous.",
                    trimmed.len()
                ));
            }
        }
        return Err(format!(
            "{op_name} refused: target block \"{raw_id}\" with original_text {:?} was not found in this note. Call read_open_note first.",
            want_trimmed
        ));
    }

    if require_original {
        return Err(format!(
            "{op_name} refused: missing required original_text for target \"{raw_id}\"."
        ));
    }

    match id_idx {
        Some(idx) => Ok((idx, blocks[idx].id.clone())),
        None => Err(format!(
            "{op_name} refused: target block \"{raw_id}\" was not found in this note. Call read_open_note first."
        )),
    }
}

/// JSON tool definitions for `read_open_note` and `propose_edits` (in-app only, never `--mcp`).
pub fn open_note_tool_definitions() -> Vec<Value> {
    vec![
        json!({
            "name": "read_open_note",
            "description": "Read the currently open note with exact [block_id] prefixes so you can propose accurate edits. Supports pagination for long notes.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "start_block": {
                        "type": "integer",
                        "description": "1-based block number to start reading from (default 1)."
                    },
                    "limit": {
                        "type": "integer",
                        "description": "Number of blocks to return (1-500, default 250)."
                    }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "propose_edits",
            "description": "Propose structured edits to the currently open note. Nothing changes until the user clicks Accept. Always call read_open_note first, and always include original_text for every replace and delete.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "summary": {
                        "type": "string",
                        "description": "Short summary of the proposed edits."
                    },
                    "edits": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "op": {
                                    "type": "string",
                                    "enum": ["replace", "insert_after", "insert_before", "append", "delete"]
                                },
                                "block_id": {
                                    "type": "string",
                                    "description": "Exact block id from read_open_note (e.g. b-3)."
                                },
                                "original_text": {
                                    "type": "string",
                                    "description": "Exact current text of block_id. Required for replace and delete."
                                },
                                "block": {
                                    "type": "object"
                                },
                                "blocks": {
                                    "type": "array",
                                    "items": { "type": "object" }
                                }
                            },
                            "required": ["op"]
                        }
                    }
                },
                "required": ["edits"],
                "additionalProperties": false
            }
        }),
    ]
}

/// Returns a paginated view of the open note with exact `[block_id]` line tags.
pub fn execute_read_open_note(snapshot: &OpenNoteSnapshot, args: &Value) -> Result<String, String> {
    let total = snapshot.blocks.len();
    let start_1 = args
        .get("start_block")
        .and_then(Value::as_u64)
        .unwrap_or(1)
        .max(1) as usize;
    let limit = args
        .get("limit")
        .and_then(Value::as_u64)
        .unwrap_or(DEFAULT_READ_LIMIT as u64)
        .clamp(1, MAX_READ_LIMIT as u64) as usize;

    let start_idx = (start_1 - 1).min(total);
    let end_idx = (start_idx + limit).min(total);
    let lines: Vec<String> = snapshot.blocks[start_idx..end_idx]
        .iter()
        .enumerate()
        .map(|(offset, b)| b.format_line(start_idx + offset))
        .collect();
    let has_more = end_idx < total;
    let payload = json!({
        "rel_path": snapshot.rel_path,
        "total_blocks": total,
        "shown_from": if total == 0 { 0 } else { start_idx + 1 },
        "shown_to": end_idx,
        "has_more": has_more,
        "next_start_block": if has_more { json!(end_idx + 1) } else { Value::Null },
        "content": lines.join("\n\n"),
    });
    Ok(payload.to_string())
}

/// Validates a `propose_edits` tool call against the open note snapshot and returns
/// the normalized JSON ops array string ready to emit to the UI.
pub fn validate_propose_edits(snapshot: &OpenNoteSnapshot, args: &Value) -> Result<String, String> {
    let Some(raw_edits) = args.get("edits").and_then(Value::as_array) else {
        return Err("propose_edits requires a non-empty 'edits' array.".to_string());
    };
    if raw_edits.is_empty() {
        return Err("propose_edits requires at least one edit operation.".to_string());
    }

    let mut validated: Vec<Value> = Vec::with_capacity(raw_edits.len());
    for (idx, item) in raw_edits.iter().enumerate() {
        let Some(obj) = item.as_object() else {
            return Err(format!("Edit #{idx} must be an object."));
        };
        let op = obj
            .get("op")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        let mut out = obj.clone();
        let raw_bid = obj.get("block_id").and_then(Value::as_str).unwrap_or("");
        let orig_text = obj
            .get("original_text")
            .or_else(|| obj.get("expected_text"))
            .and_then(Value::as_str);

        match op {
            "replace" => {
                let has_block = obj.get("block").is_some_and(Value::is_object);
                let has_blocks = obj
                    .get("blocks")
                    .and_then(Value::as_array)
                    .is_some_and(|a| !a.is_empty());
                if !has_block && !has_blocks {
                    return Err(format!(
                        "Edit #{idx} (replace) must include 'block' or non-empty 'blocks'."
                    ));
                }
                let (target_idx, resolved_id) = resolve_target_with_text(
                    &snapshot.blocks,
                    raw_bid,
                    orig_text,
                    true,
                    "replace",
                )?;
                let _ = target_idx;
                out.insert("block_id".to_string(), Value::String(resolved_id));
                if let Some(orig) = orig_text {
                    out.insert("original_text".to_string(), Value::String(orig.to_string()));
                }
            }
            "delete" => {
                let (target_idx, _) = resolve_target_with_text(
                    &snapshot.blocks,
                    raw_bid,
                    orig_text,
                    false,
                    "delete",
                )?;
                let is_divider = snapshot.blocks[target_idx].block_type == "divider";
                let (_, resolved_id) = resolve_target_with_text(
                    &snapshot.blocks,
                    raw_bid,
                    orig_text,
                    !is_divider,
                    "delete",
                )?;
                out.insert("block_id".to_string(), Value::String(resolved_id));
                if let Some(orig) = orig_text {
                    out.insert("original_text".to_string(), Value::String(orig.to_string()));
                }
            }
            "insert_after" | "insert_before" => {
                let has_block = obj.get("block").is_some_and(Value::is_object);
                let has_blocks = obj
                    .get("blocks")
                    .and_then(Value::as_array)
                    .is_some_and(|a| !a.is_empty());
                if !has_block && !has_blocks {
                    return Err(format!(
                        "Edit #{idx} ({op}) must include 'block' or non-empty 'blocks'."
                    ));
                }
                let (_, resolved_id) =
                    resolve_target_with_text(&snapshot.blocks, raw_bid, orig_text, false, op)?;
                out.insert("block_id".to_string(), Value::String(resolved_id));
            }
            "append" => {
                let has_block = obj.get("block").is_some_and(Value::is_object);
                let has_blocks = obj
                    .get("blocks")
                    .and_then(Value::as_array)
                    .is_some_and(|a| !a.is_empty());
                if !has_block && !has_blocks {
                    return Err(format!(
                        "Edit #{idx} (append) must include 'block' or non-empty 'blocks'."
                    ));
                }
            }
            other => {
                return Err(format!(
                    "Unsupported edit op \"{other}\". Use replace, insert_after, insert_before, append, or delete."
                ));
            }
        }
        validated.push(Value::Object(out));
    }

    serde_json::to_string(&validated).map_err(|e| format!("Failed to serialize edits: {e}"))
}
