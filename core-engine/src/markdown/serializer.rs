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

use super::parser::is_valid_color_name;
use super::table::escape_table_cell;
use super::types::Block;
use std::fmt::Write as _;

fn format_style_comment(color: Option<&str>, bg: Option<&str>) -> Option<String> {
    let mut parts = Vec::new();
    if let Some(c) = color.filter(|s| is_valid_color_name(s)) {
        parts.push(format!("color={c}"));
    }
    if let Some(b) = bg.filter(|s| is_valid_color_name(s)) {
        parts.push(format!("bg={b}"));
    }
    if parts.is_empty() {
        None
    } else {
        Some(format!("<!-- style:{} -->", parts.join(";")))
    }
}

fn max_backtick_run(text: &str) -> usize {
    let mut max_run = 0usize;
    let mut current = 0usize;
    for ch in text.chars() {
        if ch == '`' {
            current += 1;
            if current > max_run {
                max_run = current;
            }
        } else {
            current = 0;
        }
    }
    max_run
}

fn write_block_prefixes(
    s: &mut String,
    outdent: Option<u8>,
    color: Option<&str>,
    bg: Option<&str>,
) -> bool {
    let mut has_prefix = false;
    if let Some(d) = outdent.filter(|&v| v > 0) {
        let _ = writeln!(s, "<!-- outdent:{d} -->");
        has_prefix = true;
    }
    if let Some(style) = format_style_comment(color, bg) {
        s.push_str(&style);
        s.push('\n');
        has_prefix = true;
    }
    has_prefix
}

fn indent_prefix(indent: Option<u8>) -> String {
    let spaces = indent.unwrap_or(0).min(24) as usize;
    " ".repeat(spaces)
}

fn push_prefixed_lines(out: &mut String, prefix: &str, text: &str) {
    if prefix.is_empty() {
        out.push_str(text);
        return;
    }
    for (idx, line) in text.split('\n').enumerate() {
        if idx > 0 {
            out.push('\n');
        }
        if !line.is_empty() {
            out.push_str(prefix);
            out.push_str(line);
        }
    }
}

/// Serializes editor blocks back into clean standard Markdown.
pub fn serialize_markdown(blocks: &[Block]) -> String {
    if blocks.is_empty() {
        return String::new();
    }
    if blocks.len() == 1 {
        if let Block::Paragraph { content, .. } = &blocks[0] {
            if content.is_empty() {
                return String::new();
            }
        }
    }

    let mut out = String::new();
    let mut numbered_stack: Vec<(u8, u32)> = Vec::new();
    let mut prev_list_kind: u8 = 0; // 1 = bullet, 2 = numbered, 3 = todo, 0 = other
    let mut prev_indent: u8 = 0;

    let push_serialized = |out: &mut String,
                           prev_kind: &mut u8,
                           prev_ind: &mut u8,
                           kind: u8,
                           blk_indent: u8,
                           has_prefix_comments: bool,
                           force_paragraph_break: bool,
                           chunk: &str| {
        if !out.is_empty() {
            let tight_list_pair = !has_prefix_comments
                && !force_paragraph_break
                && ((kind != 0 && *prev_kind == kind)
                    || (kind != 0 && *prev_kind != 0 && (blk_indent > 0 || *prev_ind > 0))
                    || (blk_indent > 0 && (*prev_kind != 0 || *prev_ind > 0))
                    || (kind != 0 && *prev_ind > 0));
            if tight_list_pair {
                out.push('\n');
            } else {
                out.push_str("\n\n");
            }
        }
        out.push_str(chunk);
        *prev_kind = kind;
        *prev_ind = blk_indent;
    };

    for block in blocks {
        match block {
            Block::Frontmatter { raw, .. } => {
                numbered_stack.clear();
                push_serialized(
                    &mut out,
                    &mut prev_list_kind,
                    &mut prev_indent,
                    0,
                    0,
                    false,
                    false,
                    raw,
                );
            }
            Block::RawMarkdown { block_id, raw, .. } => {
                numbered_stack.clear();
                let mut s = raw.clone();
                if let Some(bid) = block_id.as_deref().filter(|id| !id.is_empty()) {
                    let _ = write!(s, "\n^{bid}");
                }
                push_serialized(
                    &mut out,
                    &mut prev_list_kind,
                    &mut prev_indent,
                    0,
                    0,
                    false,
                    false,
                    &s,
                );
            }
            Block::Heading {
                block_id,
                color,
                bg,
                level,
                content,
                ..
            } => {
                numbered_stack.clear();
                let hashes = "#".repeat((*level).clamp(1, 6) as usize);
                let text = content.trim_end();
                let mut s = String::new();
                write_block_prefixes(&mut s, None, color.as_deref(), bg.as_deref());
                s.push_str(&hashes);
                if !text.is_empty() {
                    let _ = write!(s, " {text}");
                }
                if let Some(bid) = block_id.as_deref().filter(|id| !id.is_empty()) {
                    let _ = write!(s, " ^{bid}");
                }
                push_serialized(
                    &mut out,
                    &mut prev_list_kind,
                    &mut prev_indent,
                    0,
                    0,
                    false,
                    false,
                    &s,
                );
            }
            Block::Paragraph {
                block_id,
                indent,
                outdent,
                color,
                bg,
                content,
                ..
            } => {
                let blk_indent = indent.unwrap_or(0).min(24);
                if blk_indent == 0 {
                    numbered_stack.clear();
                } else {
                    while numbered_stack
                        .last()
                        .is_some_and(|&(lvl, _)| lvl >= blk_indent)
                    {
                        numbered_stack.pop();
                    }
                }
                let mut s = String::new();
                let has_prefix =
                    write_block_prefixes(&mut s, *outdent, color.as_deref(), bg.as_deref());
                let pfx = indent_prefix(*indent);
                push_prefixed_lines(&mut s, &pfx, content);
                if let Some(bid) = block_id.as_deref().filter(|id| !id.is_empty()) {
                    if !content.is_empty() {
                        s.push(' ');
                    }
                    let _ = write!(s, "^{bid}");
                }
                push_serialized(
                    &mut out,
                    &mut prev_list_kind,
                    &mut prev_indent,
                    0,
                    blk_indent,
                    has_prefix,
                    false,
                    &s,
                );
            }
            Block::BulletList {
                block_id,
                indent,
                outdent,
                color,
                bg,
                content,
                ..
            } => {
                let blk_indent = indent.unwrap_or(0).min(24);
                if blk_indent == 0 {
                    numbered_stack.clear();
                } else {
                    while numbered_stack
                        .last()
                        .is_some_and(|&(lvl, _)| lvl >= blk_indent)
                    {
                        numbered_stack.pop();
                    }
                }
                let mut s = String::new();
                let has_prefix =
                    write_block_prefixes(&mut s, *outdent, color.as_deref(), bg.as_deref());
                let pfx = indent_prefix(*indent);
                s.push_str(&pfx);
                if content.is_empty() {
                    s.push_str("- ");
                } else {
                    let _ = write!(s, "- {content}");
                }
                if let Some(bid) = block_id.as_deref().filter(|id| !id.is_empty()) {
                    let _ = write!(s, " ^{bid}");
                }
                push_serialized(
                    &mut out,
                    &mut prev_list_kind,
                    &mut prev_indent,
                    1,
                    blk_indent,
                    has_prefix,
                    false,
                    &s,
                );
            }
            Block::NumberedList {
                block_id,
                indent,
                start,
                outdent,
                color,
                bg,
                content,
                ..
            } => {
                let blk_indent = indent.unwrap_or(0).min(24);
                while numbered_stack
                    .last()
                    .is_some_and(|&(lvl, _)| lvl > blk_indent)
                {
                    numbered_stack.pop();
                }
                let num = if let Some(top) = numbered_stack
                    .last_mut()
                    .filter(|(lvl, _)| *lvl == blk_indent)
                {
                    let next = start.unwrap_or_else(|| top.1.saturating_add(1));
                    top.1 = next;
                    next
                } else {
                    let next = start.unwrap_or(1);
                    numbered_stack.push((blk_indent, next));
                    next
                };
                let mut s = String::new();
                let has_prefix =
                    write_block_prefixes(&mut s, *outdent, color.as_deref(), bg.as_deref());
                let pfx = indent_prefix(*indent);
                s.push_str(&pfx);
                if content.is_empty() {
                    let _ = write!(s, "{num}. ");
                } else {
                    let _ = write!(s, "{num}. {content}");
                }
                if let Some(bid) = block_id.as_deref().filter(|id| !id.is_empty()) {
                    let _ = write!(s, " ^{bid}");
                }
                let force_break = start.is_some() && prev_list_kind == 2 && blk_indent == 0;
                push_serialized(
                    &mut out,
                    &mut prev_list_kind,
                    &mut prev_indent,
                    2,
                    blk_indent,
                    has_prefix,
                    force_break,
                    &s,
                );
            }
            Block::Todo {
                block_id,
                indent,
                outdent,
                color,
                bg,
                checked,
                content,
                ..
            } => {
                let blk_indent = indent.unwrap_or(0).min(24);
                if blk_indent == 0 {
                    numbered_stack.clear();
                } else {
                    while numbered_stack
                        .last()
                        .is_some_and(|&(lvl, _)| lvl >= blk_indent)
                    {
                        numbered_stack.pop();
                    }
                }
                let mut s = String::new();
                let has_prefix =
                    write_block_prefixes(&mut s, *outdent, color.as_deref(), bg.as_deref());
                let pfx = indent_prefix(*indent);
                s.push_str(&pfx);
                let mark = if *checked { "x" } else { " " };
                if content.is_empty() {
                    let _ = write!(s, "- [{mark}] ");
                } else {
                    let _ = write!(s, "- [{mark}] {content}");
                }
                if let Some(bid) = block_id.as_deref().filter(|id| !id.is_empty()) {
                    let _ = write!(s, " ^{bid}");
                }
                push_serialized(
                    &mut out,
                    &mut prev_list_kind,
                    &mut prev_indent,
                    3,
                    blk_indent,
                    has_prefix,
                    false,
                    &s,
                );
            }
            Block::Quote {
                block_id,
                indent,
                outdent,
                color,
                bg,
                content,
                ..
            } => {
                let blk_indent = indent.unwrap_or(0).min(24);
                if blk_indent == 0 {
                    numbered_stack.clear();
                } else {
                    while numbered_stack
                        .last()
                        .is_some_and(|&(lvl, _)| lvl >= blk_indent)
                    {
                        numbered_stack.pop();
                    }
                }
                let mut s = String::new();
                let has_prefix =
                    write_block_prefixes(&mut s, *outdent, color.as_deref(), bg.as_deref());
                let pfx = indent_prefix(*indent);
                if content.is_empty() {
                    s.push_str(&pfx);
                    s.push('>');
                } else {
                    for (idx, line) in content.split('\n').enumerate() {
                        if idx > 0 {
                            s.push('\n');
                        }
                        s.push_str(&pfx);
                        if line.is_empty() {
                            s.push('>');
                        } else {
                            let _ = write!(s, "> {line}");
                        }
                    }
                }
                if let Some(bid) = block_id.as_deref().filter(|id| !id.is_empty()) {
                    let _ = write!(s, " ^{bid}");
                }
                push_serialized(
                    &mut out,
                    &mut prev_list_kind,
                    &mut prev_indent,
                    0,
                    blk_indent,
                    has_prefix,
                    false,
                    &s,
                );
            }
            Block::Divider {
                block_id,
                outdent,
                color,
                bg,
                ..
            } => {
                numbered_stack.clear();
                let mut s = String::new();
                write_block_prefixes(&mut s, *outdent, color.as_deref(), bg.as_deref());
                s.push_str("---");
                if let Some(bid) = block_id.as_deref().filter(|id| !id.is_empty()) {
                    let _ = write!(s, "\n^{bid}");
                }
                push_serialized(
                    &mut out,
                    &mut prev_list_kind,
                    &mut prev_indent,
                    0,
                    0,
                    false,
                    false,
                    &s,
                );
            }
            Block::Code {
                block_id,
                indent,
                outdent,
                color,
                bg,
                language,
                content,
                ..
            } => {
                let blk_indent = indent.unwrap_or(0).min(24);
                if blk_indent == 0 {
                    numbered_stack.clear();
                } else {
                    while numbered_stack
                        .last()
                        .is_some_and(|&(lvl, _)| lvl >= blk_indent)
                    {
                        numbered_stack.pop();
                    }
                }
                let fence_len = max_backtick_run(content).max(2) + 1;
                let fence = "`".repeat(fence_len);
                let lang = language.trim();
                let mut s = String::new();
                let has_prefix =
                    write_block_prefixes(&mut s, *outdent, color.as_deref(), bg.as_deref());
                let pfx = indent_prefix(*indent);
                if content.is_empty() {
                    let _ = write!(s, "{pfx}{fence}{lang}\n{pfx}{fence}");
                } else {
                    let _ = writeln!(s, "{pfx}{fence}{lang}");
                    push_prefixed_lines(&mut s, &pfx, content);
                    let _ = write!(s, "\n{pfx}{fence}");
                }
                if let Some(bid) = block_id.as_deref().filter(|id| !id.is_empty()) {
                    let _ = write!(s, "\n^{bid}");
                }
                push_serialized(
                    &mut out,
                    &mut prev_list_kind,
                    &mut prev_indent,
                    0,
                    blk_indent,
                    has_prefix,
                    false,
                    &s,
                );
            }
            Block::Math {
                block_id,
                indent,
                outdent,
                color,
                bg,
                inline_delim,
                content,
                ..
            } => {
                let blk_indent = indent.unwrap_or(0).min(24);
                if blk_indent == 0 {
                    numbered_stack.clear();
                } else {
                    while numbered_stack
                        .last()
                        .is_some_and(|&(lvl, _)| lvl >= blk_indent)
                    {
                        numbered_stack.pop();
                    }
                }
                let mut s = String::new();
                let has_prefix =
                    write_block_prefixes(&mut s, *outdent, color.as_deref(), bg.as_deref());
                let pfx = indent_prefix(*indent);
                if *inline_delim && !content.contains('\n') && !content.trim().is_empty() {
                    let trimmed = content.trim();
                    let _ = write!(s, "{pfx}$$ {trimmed} $$");
                } else if content.is_empty() {
                    let _ = write!(s, "{pfx}$$\n{pfx}$$");
                } else {
                    let _ = writeln!(s, "{pfx}$$");
                    push_prefixed_lines(&mut s, &pfx, content);
                    let _ = write!(s, "\n{pfx}$$");
                }
                if let Some(bid) = block_id.as_deref().filter(|id| !id.is_empty()) {
                    let _ = write!(s, "\n^{bid}");
                }
                push_serialized(
                    &mut out,
                    &mut prev_list_kind,
                    &mut prev_indent,
                    0,
                    blk_indent,
                    has_prefix,
                    false,
                    &s,
                );
            }
            Block::Image {
                block_id,
                indent,
                outdent,
                color,
                bg,
                src,
                alt,
                ..
            } => {
                let blk_indent = indent.unwrap_or(0).min(24);
                if blk_indent == 0 {
                    numbered_stack.clear();
                } else {
                    while numbered_stack
                        .last()
                        .is_some_and(|&(lvl, _)| lvl >= blk_indent)
                    {
                        numbered_stack.pop();
                    }
                }
                let safe_alt = alt.replace(']', "\\]");
                let mut s = String::new();
                let has_prefix =
                    write_block_prefixes(&mut s, *outdent, color.as_deref(), bg.as_deref());
                let pfx = indent_prefix(*indent);
                if src.chars().any(char::is_whitespace) {
                    let _ = write!(s, "{pfx}![{safe_alt}](<{src}>)");
                } else {
                    let _ = write!(s, "{pfx}![{safe_alt}]({src})");
                }
                if let Some(bid) = block_id.as_deref().filter(|id| !id.is_empty()) {
                    let _ = write!(s, "\n^{bid}");
                }
                push_serialized(
                    &mut out,
                    &mut prev_list_kind,
                    &mut prev_indent,
                    0,
                    blk_indent,
                    has_prefix,
                    false,
                    &s,
                );
            }
            Block::Table {
                block_id,
                outdent,
                color,
                bg,
                alignments,
                col_widths,
                rows,
                ..
            } => {
                numbered_stack.clear();
                let col_count = rows
                    .iter()
                    .map(|r| r.len())
                    .max()
                    .unwrap_or(0)
                    .max(alignments.len())
                    .max(1);
                let mut lines_out = Vec::new();
                if let Some(d) = (*outdent).filter(|&v| v > 0) {
                    lines_out.push(format!("<!-- outdent:{d} -->"));
                }
                if let Some(style) = format_style_comment(color.as_deref(), bg.as_deref()) {
                    lines_out.push(style);
                }
                if !col_widths.is_empty() {
                    let mut widths_str = Vec::with_capacity(col_count);
                    for c in 0..col_count {
                        let w = col_widths.get(c).copied().unwrap_or(160).clamp(40, 2000);
                        widths_str.push(w.to_string());
                    }
                    lines_out.push(format!("<!-- col-widths:{} -->", widths_str.join(",")));
                }

                let format_row = |cells: &[String]| -> String {
                    let mut padded = Vec::with_capacity(col_count);
                    for c in 0..col_count {
                        let raw = cells.get(c).map(String::as_str).unwrap_or("");
                        padded.push(escape_table_cell(raw));
                    }
                    format!("| {} |", padded.join(" | "))
                };

                let header = rows.first().map(Vec::as_slice).unwrap_or(&[]);
                lines_out.push(format_row(header));

                let mut delims = Vec::with_capacity(col_count);
                for c in 0..col_count {
                    let align = alignments.get(c).map(String::as_str).unwrap_or("");
                    let sep = match align {
                        "left" => ":---",
                        "center" => ":---:",
                        "right" => "---:",
                        _ => "---",
                    };
                    delims.push(sep);
                }
                lines_out.push(format!("| {} |", delims.join(" | ")));

                for body_row in rows.iter().skip(1) {
                    lines_out.push(format_row(body_row));
                }

                if let Some(bid) = block_id.as_deref().filter(|id| !id.is_empty()) {
                    lines_out.push(format!("^{bid}"));
                }
                push_serialized(
                    &mut out,
                    &mut prev_list_kind,
                    &mut prev_indent,
                    0,
                    0,
                    false,
                    false,
                    &lines_out.join("\n"),
                );
            }
        }
    }

    if !out.ends_with('\n') {
        out.push('\n');
    }
    out
}
