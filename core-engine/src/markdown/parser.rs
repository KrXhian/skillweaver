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

use super::table::{parse_table_delimiter_row, split_table_row};
use super::types::Block;

pub(super) struct FenceStart {
    pub ch: char,
    pub len: usize,
    pub language: String,
}

fn next_id(counter: &mut usize) -> String {
    *counter += 1;
    format!("b-{}", *counter)
}

pub(super) fn parse_fence_open(line: &str) -> Option<FenceStart> {
    let leading_spaces = line.bytes().take_while(|&b| b == b' ').count();
    if leading_spaces > 3 {
        return None;
    }
    let rest = &line[leading_spaces..];
    let first = rest.chars().next()?;
    if first != '`' && first != '~' {
        return None;
    }
    let len = rest.chars().take_while(|&c| c == first).count();
    if len < 3 {
        return None;
    }
    let info = rest[len..].trim();
    // CommonMark forbids backticks in the info string of a backtick code fence.
    if first == '`' && info.contains('`') {
        return None;
    }
    let language = info.split_whitespace().next().unwrap_or("").to_string();
    Some(FenceStart {
        ch: first,
        len,
        language,
    })
}

pub(super) fn is_fence_close(line: &str, fence_char: char, min_len: usize) -> bool {
    let leading_spaces = line.bytes().take_while(|&b| b == b' ').count();
    if leading_spaces > 3 {
        return false;
    }
    let rest = &line[leading_spaces..];
    let len = rest.chars().take_while(|&c| c == fence_char).count();
    if len < min_len {
        return false;
    }
    rest[len..].trim().is_empty()
}

fn parse_atx_heading(line: &str) -> Option<(u8, String)> {
    let leading_spaces = line.bytes().take_while(|&b| b == b' ').count();
    if leading_spaces > 3 {
        return None;
    }
    let rest = &line[leading_spaces..];
    let level = rest.bytes().take_while(|&b| b == b'#').count();
    if level == 0 || level > 6 {
        return None;
    }
    let after_hashes = &rest[level..];
    if !after_hashes.is_empty() && !after_hashes.starts_with(' ') && !after_hashes.starts_with('\t')
    {
        return None;
    }
    let mut text = after_hashes.trim();
    // Strip optional closing sequence of `#` preceded by whitespace.
    let trimmed_end = text.trim_end_matches('#');
    if trimmed_end.len() < text.len()
        && (trimmed_end.is_empty() || trimmed_end.ends_with(' ') || trimmed_end.ends_with('\t'))
    {
        text = trimmed_end.trim_end();
    }
    Some((level as u8, text.to_string()))
}

fn parse_legacy_summary(trimmed: &str) -> Option<String> {
    let lower = trimmed.to_ascii_lowercase();
    if !lower.starts_with("<summary") {
        return None;
    }
    let open_end = trimmed.find('>')?;
    let close_start = lower.rfind("</summary>")?;
    if close_start <= open_end {
        return None;
    }
    let inner = trimmed[open_end + 1..close_start].trim();
    Some(inner.to_string())
}

pub(super) fn has_image_extension(path: &str) -> bool {
    let clean = path
        .split('#')
        .next()
        .unwrap_or(path)
        .split('?')
        .next()
        .unwrap_or(path)
        .trim();
    let lower = clean.to_ascii_lowercase();
    [".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".svg"]
        .iter()
        .any(|ext| lower.ends_with(ext))
}

fn parse_image_line(trimmed: &str) -> Option<(String, String)> {
    if trimmed.starts_with("![[")
        && trimmed.ends_with("]]")
        && !trimmed[3..trimmed.len() - 2].contains("]]")
    {
        let inner = trimmed[3..trimmed.len() - 2].trim();
        let (target, alt) = match inner.split_once('|') {
            Some((t, a)) => (t.trim(), a.trim().to_string()),
            None => (inner, String::new()),
        };
        if !target.is_empty() && has_image_extension(target) {
            return Some((target.to_string(), alt));
        }
        return None;
    }

    if trimmed.starts_with("![") && trimmed.ends_with(')') {
        let after_bang = &trimmed[2..trimmed.len() - 1];
        // Find the `](` boundary (handling escaped `\]` in alt text)
        let bytes = after_bang.as_bytes();
        let mut idx = 0usize;
        while idx + 1 < bytes.len() {
            if bytes[idx] == b'\\' {
                idx += 2;
                continue;
            }
            if bytes[idx] == b']' && bytes[idx + 1] == b'(' {
                let raw_alt = &after_bang[..idx];
                let raw_src = after_bang[idx + 2..].trim();
                let src = raw_src
                    .strip_prefix('<')
                    .and_then(|s| s.strip_suffix('>'))
                    .unwrap_or(raw_src)
                    .trim();
                if !src.is_empty() && !src.contains('\n') {
                    let alt = raw_alt.replace("\\]", "]");
                    return Some((src.to_string(), alt));
                }
                return None;
            }
            if bytes[idx] == b']' {
                return None;
            }
            idx += 1;
        }
    }

    None
}

fn is_valid_block_id(s: &str) -> bool {
    (4..=16).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

pub(crate) fn strip_trailing_block_id(text: &str) -> (&str, Option<String>) {
    let trimmed = text.trim_end();
    let Some(caret_pos) = trimmed.rfind('^') else {
        return (text, None);
    };
    let candidate = &trimmed[caret_pos + 1..];
    if !is_valid_block_id(candidate) {
        return (text, None);
    }
    if caret_pos == 0 {
        return ("", Some(candidate.to_string()));
    }
    let prev = trimmed.as_bytes()[caret_pos - 1];
    if prev == b' ' || prev == b'\t' || prev == b'\n' {
        let head = trimmed[..caret_pos].trim_end_matches([' ', '\t']);
        return (head, Some(candidate.to_string()));
    }
    (text, None)
}

fn parse_standalone_block_id_line(trimmed: &str) -> Option<String> {
    if trimmed.is_empty() {
        return None;
    }
    let rest = trimmed.strip_prefix('^')?;
    if is_valid_block_id(rest) {
        Some(rest.to_string())
    } else {
        None
    }
}

fn parse_divider_line(trimmed: &str) -> bool {
    let chars: Vec<char> = trimmed
        .chars()
        .filter(|c| !c.is_ascii_whitespace())
        .collect();
    if chars.len() < 3 {
        return false;
    }
    let marker = chars[0];
    (marker == '-' || marker == '*' || marker == '_') && chars.iter().all(|&c| c == marker)
}

fn parse_todo_line(line: &str) -> Option<(bool, String)> {
    let leading_spaces = line.bytes().take_while(|&b| b == b' ').count();
    if leading_spaces > 3 {
        return None;
    }
    let rest = &line[leading_spaces..];
    let first = rest.as_bytes().first().copied()?;
    if first != b'-' && first != b'*' && first != b'+' {
        return None;
    }
    let after_bullet = &rest[1..];
    if !after_bullet.starts_with(' ') && !after_bullet.starts_with('\t') {
        return None;
    }
    let after_ws = after_bullet.trim_start_matches([' ', '\t']);
    let bytes = after_ws.as_bytes();
    if bytes.len() < 3 || bytes[0] != b'[' || bytes[2] != b']' {
        return None;
    }
    let checked = match bytes[1] {
        b' ' => false,
        b'x' | b'X' => true,
        _ => return None,
    };
    let tail = &after_ws[3..];
    if tail.is_empty() {
        return Some((checked, String::new()));
    }
    if tail.starts_with(' ') || tail.starts_with('\t') {
        return Some((checked, tail[1..].to_string()));
    }
    None
}

fn parse_bullet_line(line: &str) -> Option<String> {
    if parse_divider_line(line.trim()) || parse_todo_line(line).is_some() {
        return None;
    }
    let leading_spaces = line.bytes().take_while(|&b| b == b' ').count();
    if leading_spaces > 3 {
        return None;
    }
    let rest = &line[leading_spaces..];
    let first = rest.as_bytes().first().copied()?;
    if first != b'-' && first != b'*' && first != b'+' {
        return None;
    }
    let after = &rest[1..];
    if !after.starts_with(' ') && !after.starts_with('\t') {
        return None;
    }
    Some(after[1..].to_string())
}

fn parse_numbered_line(line: &str) -> Option<String> {
    let leading_spaces = line.bytes().take_while(|&b| b == b' ').count();
    if leading_spaces > 3 {
        return None;
    }
    let rest = &line[leading_spaces..];
    let digits = rest.bytes().take_while(|b| b.is_ascii_digit()).count();
    if digits == 0 || digits > 9 {
        return None;
    }
    let after_digits = &rest[digits..];
    let after_dot = after_digits.strip_prefix('.')?;
    if !after_dot.starts_with(' ') && !after_dot.starts_with('\t') {
        return None;
    }
    Some(after_dot[1..].to_string())
}

fn parse_quote_line(line: &str) -> Option<String> {
    let leading_spaces = line.bytes().take_while(|&b| b == b' ').count();
    if leading_spaces > 3 {
        return None;
    }
    let rest = line[leading_spaces..].strip_prefix('>')?;
    let content = rest.strip_prefix(' ').unwrap_or(rest);
    Some(content.to_string())
}

fn parse_outdent_comment(trimmed: &str) -> Option<u8> {
    let inner = trimmed.strip_prefix("<!--")?.strip_suffix("-->")?.trim();
    let val = inner.strip_prefix("outdent:")?.trim();
    let n = val.parse::<u8>().ok()?;
    if (1..=4).contains(&n) {
        Some(n)
    } else {
        None
    }
}

fn parse_col_widths_comment(trimmed: &str) -> Option<Vec<u16>> {
    let inner = trimmed.strip_prefix("<!--")?.strip_suffix("-->")?.trim();
    let val = inner.strip_prefix("col-widths:")?.trim();
    if val.is_empty() {
        return None;
    }
    let mut widths = Vec::new();
    for part in val.split(',') {
        let w = part.trim().parse::<u16>().ok()?;
        if !(40..=2000).contains(&w) {
            return None;
        }
        widths.push(w);
    }
    if widths.is_empty() {
        None
    } else {
        Some(widths)
    }
}

pub(super) fn is_valid_color_name(s: &str) -> bool {
    matches!(
        s,
        "gray" | "brown" | "orange" | "yellow" | "green" | "blue" | "purple" | "pink" | "red"
    )
}

#[derive(Default)]
struct BlockStyle {
    color: Option<String>,
    bg: Option<String>,
}

fn parse_style_comment(trimmed: &str) -> Option<BlockStyle> {
    let inner = trimmed.strip_prefix("<!--")?.strip_suffix("-->")?.trim();
    let val = inner.strip_prefix("style:")?.trim();
    if val.is_empty() {
        return None;
    }
    let mut color: Option<String> = None;
    let mut bg: Option<String> = None;
    for part in val.split(';') {
        let p = part.trim();
        if p.is_empty() {
            continue;
        }
        let (k, v) = p.split_once('=')?;
        let key = k.trim();
        let name = v.trim();
        if !is_valid_color_name(name) {
            return None;
        }
        match key {
            "color" => color = Some(name.to_string()),
            "bg" => bg = Some(name.to_string()),
            _ => return None,
        }
    }
    if color.is_none() && bg.is_none() {
        None
    } else {
        Some(BlockStyle { color, bg })
    }
}

#[derive(Default)]
struct MarkdownParser<'a> {
    blocks: Vec<Block>,
    counter: usize,
    para_lines: Vec<&'a str>,
    pending_outdent: Option<u8>,
    pending_col_widths: Vec<u16>,
    pending_color: Option<String>,
    pending_bg: Option<String>,
}

impl<'a> MarkdownParser<'a> {
    fn next_block_id(&mut self) -> String {
        next_id(&mut self.counter)
    }

    fn flush_paragraph(&mut self) {
        if self.para_lines.is_empty() {
            return;
        }
        let joined = self.para_lines.join("\n");
        self.para_lines.clear();
        self.pending_col_widths.clear();
        let (clean, block_id) = strip_trailing_block_id(&joined);
        let id = self.next_block_id();
        self.blocks.push(Block::Paragraph {
            id,
            block_id,
            outdent: self.pending_outdent.take(),
            color: self.pending_color.take(),
            bg: self.pending_bg.take(),
            content: clean.to_string(),
        });
    }

    fn try_attach_block_id(&mut self, bid: String) -> bool {
        match self.blocks.last_mut() {
            Some(Block::Code { block_id, .. })
            | Some(Block::Image { block_id, .. })
            | Some(Block::Table { block_id, .. })
            | Some(Block::Divider { block_id, .. })
                if block_id.is_none() =>
            {
                *block_id = Some(bid);
                true
            }
            _ => false,
        }
    }

    fn parse_table_at(&mut self, lines: &[&'a str], start: usize) -> Option<usize> {
        if start + 1 >= lines.len() {
            return None;
        }
        let header_cells = split_table_row(lines[start])?;
        let alignments = parse_table_delimiter_row(lines[start + 1])?;
        if header_cells.is_empty() || header_cells.len() != alignments.len() {
            return None;
        }

        self.flush_paragraph();
        let col_count = header_cells.len();
        let mut col_widths = std::mem::take(&mut self.pending_col_widths);
        if !col_widths.is_empty() {
            col_widths.resize(col_count, 160);
        }
        let mut rows = vec![header_cells];
        let mut i = start + 2;
        while i < lines.len() {
            let body_line = lines[i];
            let body_trimmed = body_line.trim();
            if body_trimmed.is_empty()
                || parse_fence_open(body_line).is_some()
                || parse_atx_heading(body_line).is_some()
                || parse_outdent_comment(body_trimmed).is_some()
                || parse_style_comment(body_trimmed).is_some()
                || parse_col_widths_comment(body_trimmed).is_some()
                || parse_standalone_block_id_line(body_trimmed).is_some()
                || parse_quote_line(body_line).is_some()
                || parse_todo_line(body_line).is_some()
                || parse_bullet_line(body_line).is_some()
                || parse_numbered_line(body_line).is_some()
                || parse_divider_line(body_trimmed)
            {
                break;
            }
            let Some(mut cells) = split_table_row(body_line) else {
                break;
            };
            cells.resize(col_count, String::new());
            rows.push(cells);
            i += 1;
        }

        let id = self.next_block_id();
        self.blocks.push(Block::Table {
            id,
            block_id: None,
            outdent: self.pending_outdent.take(),
            color: self.pending_color.take(),
            bg: self.pending_bg.take(),
            alignments,
            col_widths,
            rows,
        });
        Some(i)
    }

    fn parse_lines(&mut self, lines: &[&'a str]) {
        let mut i = 0usize;
        while i < lines.len() {
            let line = lines[i];

            if let Some(fence) = parse_fence_open(line) {
                self.flush_paragraph();
                self.pending_col_widths.clear();
                let mut code_lines = Vec::new();
                i += 1;
                while i < lines.len() {
                    if is_fence_close(lines[i], fence.ch, fence.len) {
                        i += 1;
                        break;
                    }
                    code_lines.push(lines[i]);
                    i += 1;
                }
                let id = self.next_block_id();
                self.blocks.push(Block::Code {
                    id,
                    block_id: None,
                    outdent: self.pending_outdent.take(),
                    color: self.pending_color.take(),
                    bg: self.pending_bg.take(),
                    language: fence.language,
                    content: code_lines.join("\n"),
                });
                continue;
            }

            let trimmed = line.trim();
            let lower_trimmed = trimmed.to_ascii_lowercase();

            if lower_trimmed.starts_with("<details") || lower_trimmed == "</details>" {
                self.flush_paragraph();
                i += 1;
                continue;
            }

            if let Some(outdent_val) = parse_outdent_comment(trimmed) {
                self.flush_paragraph();
                self.pending_outdent = Some(outdent_val);
                i += 1;
                continue;
            }

            if let Some(style) = parse_style_comment(trimmed) {
                self.flush_paragraph();
                self.pending_color = style.color;
                self.pending_bg = style.bg;
                i += 1;
                continue;
            }

            if let Some(widths) = parse_col_widths_comment(trimmed) {
                self.flush_paragraph();
                self.pending_col_widths = widths;
                i += 1;
                continue;
            }

            if let Some(summary) = parse_legacy_summary(trimmed) {
                self.flush_paragraph();
                self.pending_outdent = None;
                self.pending_col_widths.clear();
                let (clean, block_id) = strip_trailing_block_id(&summary);
                let id = self.next_block_id();
                self.blocks.push(Block::Heading {
                    id,
                    block_id,
                    color: self.pending_color.take(),
                    bg: self.pending_bg.take(),
                    level: 2,
                    content: clean.to_string(),
                });
                i += 1;
                continue;
            }

            if let Some((level, content)) = parse_atx_heading(line) {
                self.flush_paragraph();
                self.pending_outdent = None;
                self.pending_col_widths.clear();
                let (clean, block_id) = strip_trailing_block_id(&content);
                let id = self.next_block_id();
                self.blocks.push(Block::Heading {
                    id,
                    block_id,
                    color: self.pending_color.take(),
                    bg: self.pending_bg.take(),
                    level,
                    content: clean.to_string(),
                });
                i += 1;
                continue;
            }

            if let Some((src, alt)) = parse_image_line(trimmed) {
                self.flush_paragraph();
                self.pending_col_widths.clear();
                let id = self.next_block_id();
                self.blocks.push(Block::Image {
                    id,
                    block_id: None,
                    outdent: self.pending_outdent.take(),
                    color: self.pending_color.take(),
                    bg: self.pending_bg.take(),
                    src,
                    alt,
                });
                i += 1;
                continue;
            }

            if self.para_lines.is_empty() {
                if let Some(bid) = parse_standalone_block_id_line(trimmed) {
                    if self.try_attach_block_id(bid) {
                        i += 1;
                        continue;
                    }
                }
            }

            if let Some(next_idx) = self.parse_table_at(lines, i) {
                i = next_idx;
                continue;
            }

            if self.para_lines.is_empty() && parse_divider_line(trimmed) {
                self.pending_col_widths.clear();
                let id = self.next_block_id();
                self.blocks.push(Block::Divider {
                    id,
                    block_id: None,
                    outdent: self.pending_outdent.take(),
                    color: self.pending_color.take(),
                    bg: self.pending_bg.take(),
                });
                i += 1;
                continue;
            }

            if let Some(first_quote) = parse_quote_line(line) {
                self.flush_paragraph();
                self.pending_col_widths.clear();
                let mut quote_lines = vec![first_quote];
                i += 1;
                while i < lines.len() {
                    let next_trimmed = lines[i].trim();
                    if next_trimmed.is_empty()
                        || parse_fence_open(lines[i]).is_some()
                        || parse_atx_heading(lines[i]).is_some()
                        || parse_outdent_comment(next_trimmed).is_some()
                        || parse_style_comment(next_trimmed).is_some()
                        || parse_col_widths_comment(next_trimmed).is_some()
                    {
                        break;
                    }
                    if let Some(q_line) = parse_quote_line(lines[i]) {
                        quote_lines.push(q_line);
                        i += 1;
                    } else {
                        break;
                    }
                }
                let joined = quote_lines.join("\n");
                let (clean, block_id) = strip_trailing_block_id(&joined);
                let id = self.next_block_id();
                self.blocks.push(Block::Quote {
                    id,
                    block_id,
                    outdent: self.pending_outdent.take(),
                    color: self.pending_color.take(),
                    bg: self.pending_bg.take(),
                    content: clean.to_string(),
                });
                continue;
            }

            if let Some((checked, content)) = parse_todo_line(line) {
                self.flush_paragraph();
                self.pending_col_widths.clear();
                let (clean, block_id) = strip_trailing_block_id(&content);
                let id = self.next_block_id();
                self.blocks.push(Block::Todo {
                    id,
                    block_id,
                    outdent: self.pending_outdent.take(),
                    color: self.pending_color.take(),
                    bg: self.pending_bg.take(),
                    checked,
                    content: clean.to_string(),
                });
                i += 1;
                continue;
            }

            if let Some(content) = parse_bullet_line(line) {
                self.flush_paragraph();
                self.pending_col_widths.clear();
                let (clean, block_id) = strip_trailing_block_id(&content);
                let id = self.next_block_id();
                self.blocks.push(Block::BulletList {
                    id,
                    block_id,
                    outdent: self.pending_outdent.take(),
                    color: self.pending_color.take(),
                    bg: self.pending_bg.take(),
                    content: clean.to_string(),
                });
                i += 1;
                continue;
            }

            if let Some(content) = parse_numbered_line(line) {
                self.flush_paragraph();
                self.pending_col_widths.clear();
                let (clean, block_id) = strip_trailing_block_id(&content);
                let id = self.next_block_id();
                self.blocks.push(Block::NumberedList {
                    id,
                    block_id,
                    outdent: self.pending_outdent.take(),
                    color: self.pending_color.take(),
                    bg: self.pending_bg.take(),
                    content: clean.to_string(),
                });
                i += 1;
                continue;
            }

            if trimmed.is_empty() {
                self.flush_paragraph();
                i += 1;
                continue;
            }

            self.para_lines.push(line);
            i += 1;
        }

        self.flush_paragraph();

        if self.blocks.is_empty() {
            let id = self.next_block_id();
            self.blocks.push(Block::Paragraph {
                id,
                block_id: None,
                outdent: None,
                color: None,
                bg: None,
                content: String::new(),
            });
        }
    }
}

/// Parses a Markdown string into Skillweaver editor blocks.
pub fn parse_markdown(input: &str) -> Vec<Block> {
    let normalized = input.replace("\r\n", "\n").replace('\r', "\n");
    let lines: Vec<&str> = normalized.split('\n').collect();
    let mut parser = MarkdownParser::default();
    parser.parse_lines(&lines);
    parser.blocks
}
