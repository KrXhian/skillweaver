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

const MAX_BLOCK_INDENT: u8 = 24;

pub(super) struct FenceStart {
    pub indent: u8,
    pub ch: char,
    pub len: usize,
    pub language: String,
}

fn next_id(counter: &mut usize) -> String {
    *counter += 1;
    format!("b-{}", *counter)
}

fn leading_indent(line: &str) -> (u8, usize) {
    let mut spaces = 0usize;
    let mut byte_idx = 0usize;
    for ch in line.chars() {
        match ch {
            ' ' => {
                spaces += 1;
                byte_idx += 1;
            }
            '\t' => {
                spaces += 2;
                byte_idx += 1;
            }
            _ => break,
        }
    }
    (spaces.min(MAX_BLOCK_INDENT as usize) as u8, byte_idx)
}

fn strip_leading_spaces(line: &str, max_spaces: u8) -> &str {
    let mut removed = 0u8;
    let mut byte_idx = 0usize;
    for ch in line.chars() {
        if removed >= max_spaces {
            break;
        }
        match ch {
            ' ' => {
                removed += 1;
                byte_idx += 1;
            }
            '\t' => {
                removed = removed.saturating_add(2);
                byte_idx += 1;
            }
            _ => break,
        }
    }
    &line[byte_idx..]
}

pub(super) fn parse_fence_open(line: &str) -> Option<FenceStart> {
    parse_fence_open_with_max_indent(line, 3)
}

fn parse_fence_open_with_max_indent(line: &str, max_indent: u8) -> Option<FenceStart> {
    let (indent, byte_idx) = leading_indent(line);
    if indent > max_indent {
        return None;
    }
    let rest = &line[byte_idx..];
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
    let language = info.to_string();
    Some(FenceStart {
        indent,
        ch: first,
        len,
        language,
    })
}

pub(super) fn is_fence_close(line: &str, fence_char: char, min_len: usize) -> bool {
    is_fence_close_with_max_indent(line, fence_char, min_len, 3)
}

fn is_fence_close_with_max_indent(
    line: &str,
    fence_char: char,
    min_len: usize,
    max_indent: u8,
) -> bool {
    let (indent, byte_idx) = leading_indent(line);
    if indent > max_indent {
        return false;
    }
    let rest = &line[byte_idx..];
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

fn parse_todo_line(line: &str) -> Option<(u8, bool, String)> {
    let (indent, byte_idx) = leading_indent(line);
    let rest = &line[byte_idx..];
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
        return Some((indent, checked, String::new()));
    }
    if tail.starts_with(' ') || tail.starts_with('\t') {
        return Some((indent, checked, tail[1..].to_string()));
    }
    None
}

fn parse_bullet_line(line: &str) -> Option<(u8, String)> {
    if parse_divider_line(line.trim()) || parse_todo_line(line).is_some() {
        return None;
    }
    let (indent, byte_idx) = leading_indent(line);
    let rest = &line[byte_idx..];
    let first = rest.as_bytes().first().copied()?;
    if first != b'-' && first != b'*' && first != b'+' {
        return None;
    }
    let after = &rest[1..];
    if !after.starts_with(' ') && !after.starts_with('\t') {
        return None;
    }
    Some((indent, after[1..].to_string()))
}

fn parse_numbered_line(line: &str) -> Option<(u8, u32, String)> {
    let (indent, byte_idx) = leading_indent(line);
    let rest = &line[byte_idx..];
    let digits = rest.bytes().take_while(|b| b.is_ascii_digit()).count();
    if digits == 0 || digits > 9 {
        return None;
    }
    let ordinal = rest[..digits].parse::<u32>().ok()?;
    let after_digits = &rest[digits..];
    let after_dot = after_digits.strip_prefix('.')?;
    if !after_dot.starts_with(' ') && !after_dot.starts_with('\t') {
        return None;
    }
    Some((indent, ordinal, after_dot[1..].to_string()))
}

fn parse_quote_line_with_max_indent(line: &str, max_indent: u8) -> Option<(u8, String)> {
    let (indent, byte_idx) = leading_indent(line);
    if indent > max_indent {
        return None;
    }
    let rest = line[byte_idx..].strip_prefix('>')?;
    let content = rest.strip_prefix(' ').unwrap_or(rest);
    Some((indent, content.to_string()))
}

fn parse_quote_line(line: &str) -> Option<String> {
    parse_quote_line_with_max_indent(line, 3).map(|(_, content)| content)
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

const RAW_HTML_TAGS: &[&str] = &[
    "details",
    "div",
    "style",
    "table",
    "section",
    "article",
    "aside",
    "figure",
    "iframe",
    "script",
    "svg",
    "blockquote",
    "pre",
];

fn parse_html_block_tag(line: &str) -> Option<&'static str> {
    let leading = line.bytes().take_while(|&b| b == b' ').count();
    if leading > 3 {
        return None;
    }
    let trimmed = &line[leading..];
    if !trimmed.starts_with('<') || trimmed.starts_with("</") || trimmed.starts_with("<!") {
        return None;
    }
    let after_lt = &trimmed[1..];
    let tag_len = after_lt
        .bytes()
        .take_while(|b| b.is_ascii_alphanumeric())
        .count();
    if tag_len == 0 {
        return None;
    }
    let tag_raw = &after_lt[..tag_len];
    let next = after_lt.as_bytes().get(tag_len).copied();
    if !matches!(
        next,
        Some(b'>') | Some(b' ') | Some(b'\t') | Some(b'/') | None
    ) {
        return None;
    }
    RAW_HTML_TAGS
        .iter()
        .copied()
        .find(|t| tag_raw.eq_ignore_ascii_case(t))
}

fn count_tag_delta(line: &str, tag: &str) -> isize {
    let lower = line.to_ascii_lowercase();
    let open_pat = format!("<{tag}");
    let close_pat = format!("</{tag}>");
    let mut delta = 0isize;
    let mut pos = 0usize;
    while let Some(rel) = lower[pos..].find(&open_pat) {
        let abs = pos + rel;
        let after = abs + open_pat.len();
        let next = lower.as_bytes().get(after).copied();
        if matches!(next, Some(b'>') | Some(b' ') | Some(b'\t') | Some(b'/')) {
            delta += 1;
        }
        pos = after;
    }
    pos = 0;
    while let Some(rel) = lower[pos..].find(&close_pat) {
        delta -= 1;
        pos += rel + close_pat.len();
    }
    delta
}

fn is_footnote_def_start(line: &str) -> bool {
    let leading = line.bytes().take_while(|&b| b == b' ').count();
    if leading > 3 {
        return false;
    }
    let rest = &line[leading..];
    let Some(after) = rest.strip_prefix("[^") else {
        return false;
    };
    let Some(end) = after.find("]:") else {
        return false;
    };
    let label = &after[..end];
    !label.is_empty()
        && !label
            .chars()
            .any(|c| c.is_whitespace() || c == '[' || c == ']')
}

fn is_ref_link_def(line: &str) -> bool {
    let leading = line.bytes().take_while(|&b| b == b' ').count();
    if leading > 3 {
        return false;
    }
    let rest = &line[leading..];
    if !rest.starts_with('[') || rest.starts_with("[^") || rest.starts_with("[[") {
        return false;
    }
    let Some(end) = rest[1..].find("]:") else {
        return false;
    };
    let label = &rest[1..1 + end];
    if label.trim().is_empty() || label.contains('[') || label.contains(']') {
        return false;
    }
    let after = &rest[1 + end + 2..];
    !after.is_empty()
        && (after.starts_with(' ') || after.starts_with('\t'))
        && !after.trim().is_empty()
}

fn is_indented_continuation(line: &str) -> bool {
    line.starts_with("  ") || line.starts_with('\t')
}

fn try_parse_frontmatter(lines: &[&str]) -> Option<(usize, String)> {
    if lines.first().map(|l| l.trim_end()) != Some("---") {
        return None;
    }
    let mut j = 1usize;
    let mut has_yaml_kv = false;
    while j < lines.len() {
        let trimmed_end = lines[j].trim_end();
        if trimmed_end == "---" || trimmed_end == "..." {
            if j > 1 && has_yaml_kv {
                return Some((j + 1, lines[0..=j].join("\n")));
            }
            return None;
        }
        let t = lines[j].trim();
        if !t.is_empty() && !t.starts_with('#') && t.contains(':') {
            has_yaml_kv = true;
        }
        j += 1;
    }
    None
}

pub(super) struct SpannedBlock {
    pub block: Block,
    pub start_line: usize,
    pub end_line: usize,
    pub is_synthetic_empty: bool,
}

#[derive(Default)]
struct MarkdownParser<'a> {
    blocks: Vec<Block>,
    spans: Vec<(usize, usize, bool)>,
    counter: usize,
    para_lines: Vec<&'a str>,
    para_start_line: Option<usize>,
    para_end_line: Option<usize>,
    para_indent: Option<u8>,
    pending_outdent: Option<u8>,
    pending_outdent_start: Option<usize>,
    pending_col_widths: Vec<u16>,
    pending_col_widths_start: Option<usize>,
    pending_color: Option<String>,
    pending_bg: Option<String>,
    pending_style_start: Option<usize>,
    numbered_stack: Vec<(u8, u32)>,
}

impl<'a> MarkdownParser<'a> {
    fn next_block_id(&mut self) -> String {
        next_id(&mut self.counter)
    }

    fn in_list_context(&self) -> bool {
        matches!(
            self.blocks.last(),
            Some(Block::BulletList { .. })
                | Some(Block::NumberedList { .. })
                | Some(Block::Todo { .. })
        ) || matches!(
            self.blocks.last(),
            Some(Block::Paragraph {
                indent: Some(_),
                ..
            }) | Some(Block::Quote {
                indent: Some(_),
                ..
            }) | Some(Block::Code {
                indent: Some(_),
                ..
            }) | Some(Block::Math {
                indent: Some(_),
                ..
            }) | Some(Block::Image {
                indent: Some(_),
                ..
            })
        )
    }

    fn pop_numbered_for_indent(&mut self, indent: u8) {
        if indent == 0 {
            self.numbered_stack.clear();
        } else {
            while self
                .numbered_stack
                .last()
                .is_some_and(|&(lvl, _)| lvl >= indent)
            {
                self.numbered_stack.pop();
            }
        }
    }

    fn record_numbered(&mut self, indent: u8, ordinal: u32) -> Option<u32> {
        while self
            .numbered_stack
            .last()
            .is_some_and(|&(lvl, _)| lvl > indent)
        {
            self.numbered_stack.pop();
        }
        let expected = if self
            .numbered_stack
            .last()
            .is_some_and(|&(lvl, _)| lvl == indent)
        {
            self.numbered_stack
                .last()
                .map(|(_, prev)| prev.saturating_add(1))
                .unwrap_or(1)
        } else {
            1
        };
        let start = (ordinal != expected).then_some(ordinal);
        if let Some(top) = self
            .numbered_stack
            .last_mut()
            .filter(|(lvl, _)| *lvl == indent)
        {
            top.1 = ordinal;
        } else {
            self.numbered_stack.push((indent, ordinal));
        }
        start
    }

    fn push_block(
        &mut self,
        block: Block,
        own_start: usize,
        end_line: usize,
        consumed_outdent_start: Option<usize>,
        consumed_style_start: Option<usize>,
        consumed_col_widths_start: Option<usize>,
    ) {
        let mut start = own_start;
        for s in [
            consumed_outdent_start,
            consumed_style_start,
            consumed_col_widths_start,
        ]
        .into_iter()
        .flatten()
        {
            start = start.min(s);
        }
        self.blocks.push(block);
        self.spans.push((start, end_line, false));
    }

    fn take_style(&mut self) -> (Option<String>, Option<String>, Option<usize>) {
        let color = self.pending_color.take();
        let bg = self.pending_bg.take();
        let start = if color.is_some() || bg.is_some() {
            self.pending_style_start.take()
        } else {
            self.pending_style_start = None;
            None
        };
        (color, bg, start)
    }

    fn take_outdent(&mut self) -> (Option<u8>, Option<usize>) {
        let out = self.pending_outdent.take();
        let start = if out.is_some() {
            self.pending_outdent_start.take()
        } else {
            self.pending_outdent_start = None;
            None
        };
        (out, start)
    }

    fn clear_col_widths(&mut self) {
        self.pending_col_widths.clear();
        self.pending_col_widths_start = None;
    }

    fn flush_paragraph(&mut self) {
        if self.para_lines.is_empty() {
            return;
        }
        let own_start = self.para_start_line.take().unwrap_or(0);
        let end_line = self.para_end_line.take().unwrap_or(own_start + 1);
        let indent = self.para_indent.take();
        let joined = if let Some(sp) = indent {
            self.para_lines
                .iter()
                .map(|l| strip_leading_spaces(l, sp))
                .collect::<Vec<_>>()
                .join("\n")
        } else {
            self.para_lines.join("\n")
        };
        self.para_lines.clear();
        self.clear_col_widths();
        self.pop_numbered_for_indent(indent.unwrap_or(0));
        let (clean, block_id) = strip_trailing_block_id(&joined);
        let id = self.next_block_id();
        let (outdent, out_start) = self.take_outdent();
        let (color, bg, style_start) = self.take_style();
        self.push_block(
            Block::Paragraph {
                id,
                block_id,
                source_md: None,
                indent,
                outdent,
                color,
                bg,
                content: clean.to_string(),
            },
            own_start,
            end_line,
            out_start,
            style_start,
            None,
        );
    }

    fn try_attach_block_id(&mut self, bid: String, line_idx: usize) -> bool {
        let attached = match self.blocks.last_mut() {
            Some(Block::Code { block_id, .. })
            | Some(Block::Math { block_id, .. })
            | Some(Block::Image { block_id, .. })
            | Some(Block::Table { block_id, .. })
            | Some(Block::Divider { block_id, .. })
            | Some(Block::RawMarkdown { block_id, .. })
                if block_id.is_none() =>
            {
                *block_id = Some(bid);
                true
            }
            _ => false,
        };
        if attached {
            if let Some(last_span) = self.spans.last_mut() {
                last_span.1 = last_span.1.max(line_idx + 1);
            }
        }
        attached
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
        self.numbered_stack.clear();
        let col_count = header_cells.len();
        let mut col_widths = std::mem::take(&mut self.pending_col_widths);
        let cw_start = if !col_widths.is_empty() {
            col_widths.resize(col_count, 160);
            self.pending_col_widths_start.take()
        } else {
            self.pending_col_widths_start = None;
            None
        };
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
            if cells.len() < col_count {
                cells.resize(col_count, String::new());
            }
            rows.push(cells);
            i += 1;
        }

        let id = self.next_block_id();
        let (outdent, out_start) = self.take_outdent();
        let (color, bg, style_start) = self.take_style();
        self.push_block(
            Block::Table {
                id,
                block_id: None,
                source_md: None,
                outdent,
                color,
                bg,
                alignments,
                col_widths,
                rows,
            },
            start,
            i,
            out_start,
            style_start,
            cw_start,
        );
        Some(i)
    }

    fn parse_math_at(
        &mut self,
        lines: &[&'a str],
        start: usize,
        max_nested_indent: u8,
    ) -> Option<usize> {
        let line = lines[start];
        let (indent, byte_idx) = leading_indent(line);
        if indent > max_nested_indent {
            return None;
        }
        let rest = &line[byte_idx..];
        if !rest.starts_with("$$") {
            return None;
        }

        self.flush_paragraph();
        self.clear_col_widths();
        self.pop_numbered_for_indent(indent);

        let (without_bid, mut block_id) = strip_trailing_block_id(rest.trim_end());
        let trimmed_first = without_bid.trim_end();
        if trimmed_first.len() >= 4 && trimmed_first.ends_with("$$") {
            let inner = &trimmed_first[2..trimmed_first.len() - 2];
            if !inner.contains("$$") {
                let id = self.next_block_id();
                let (outdent, out_start) = self.take_outdent();
                let (color, bg, style_start) = self.take_style();
                self.push_block(
                    Block::Math {
                        id,
                        block_id,
                        source_md: None,
                        indent: (indent > 0).then_some(indent),
                        outdent,
                        color,
                        bg,
                        inline_delim: true,
                        content: inner.trim().to_string(),
                    },
                    start,
                    start + 1,
                    out_start,
                    style_start,
                    None,
                );
                return Some(start + 1);
            }
        }

        let mut math_lines: Vec<String> = Vec::new();
        let first_tail = trimmed_first[2..].trim_start();
        if !first_tail.is_empty() {
            math_lines.push(first_tail.to_string());
        }

        let mut end = start + 1;
        while end < lines.len() {
            let raw_line = if indent > 0 {
                strip_leading_spaces(lines[end], indent)
            } else {
                lines[end]
            };
            let (line_no_bid, close_bid) = strip_trailing_block_id(raw_line.trim_end());
            let line_trimmed = line_no_bid.trim_end();
            if let Some(stripped) = line_trimmed.strip_suffix("$$") {
                if block_id.is_none() {
                    block_id = close_bid;
                }
                let before_close = stripped.trim_end();
                if !before_close.is_empty() {
                    math_lines.push(before_close.to_string());
                }
                end += 1;
                break;
            }
            math_lines.push(raw_line.to_string());
            end += 1;
        }

        let id = self.next_block_id();
        let (outdent, out_start) = self.take_outdent();
        let (color, bg, style_start) = self.take_style();
        self.push_block(
            Block::Math {
                id,
                block_id,
                source_md: None,
                indent: (indent > 0).then_some(indent),
                outdent,
                color,
                bg,
                inline_delim: false,
                content: math_lines.join("\n"),
            },
            start,
            end,
            out_start,
            style_start,
            None,
        );
        Some(end)
    }

    fn parse_raw_markdown_at(&mut self, lines: &[&'a str], start: usize) -> Option<usize> {
        let line = lines[start];
        let trimmed = line.trim();

        // 1. Non-Skillweaver HTML comments
        if trimmed.starts_with("<!--")
            && parse_outdent_comment(trimmed).is_none()
            && parse_style_comment(trimmed).is_none()
            && parse_col_widths_comment(trimmed).is_none()
        {
            self.flush_paragraph();
            self.numbered_stack.clear();
            let mut end = start + 1;
            if !trimmed.contains("-->") {
                while end < lines.len() {
                    let has_close = lines[end].contains("-->");
                    end += 1;
                    if has_close {
                        break;
                    }
                }
            }
            let id = self.next_block_id();
            self.push_block(
                Block::RawMarkdown {
                    id,
                    block_id: None,
                    raw: lines[start..end].join("\n"),
                },
                start,
                end,
                None,
                None,
                None,
            );
            return Some(end);
        }

        // 2. Raw HTML container blocks (<details>, <div>, <style>, etc.)
        if let Some(tag) = parse_html_block_tag(line) {
            self.flush_paragraph();
            self.numbered_stack.clear();
            let mut depth = count_tag_delta(line, tag);
            let mut end = start + 1;
            while depth > 0 && end < lines.len() {
                depth += count_tag_delta(lines[end], tag);
                end += 1;
            }
            let id = self.next_block_id();
            self.push_block(
                Block::RawMarkdown {
                    id,
                    block_id: None,
                    raw: lines[start..end].join("\n"),
                },
                start,
                end,
                None,
                None,
                None,
            );
            return Some(end);
        }

        // 3. Footnote definitions ([^label]: ...)
        if is_footnote_def_start(line) {
            self.flush_paragraph();
            self.numbered_stack.clear();
            let mut end = start + 1;
            while end < lines.len() {
                let next = lines[end];
                if is_indented_continuation(next) {
                    end += 1;
                    continue;
                }
                if next.trim().is_empty()
                    && end + 1 < lines.len()
                    && is_indented_continuation(lines[end + 1])
                {
                    end += 1;
                    continue;
                }
                break;
            }
            let id = self.next_block_id();
            self.push_block(
                Block::RawMarkdown {
                    id,
                    block_id: None,
                    raw: lines[start..end].join("\n"),
                },
                start,
                end,
                None,
                None,
                None,
            );
            return Some(end);
        }

        // 5. Reference link definitions ([label]: url "title")
        if is_ref_link_def(line) {
            self.flush_paragraph();
            self.numbered_stack.clear();
            let mut end = start + 1;
            while end < lines.len() {
                let next = lines[end];
                if is_ref_link_def(next) || is_indented_continuation(next) {
                    end += 1;
                } else {
                    break;
                }
            }
            let id = self.next_block_id();
            self.push_block(
                Block::RawMarkdown {
                    id,
                    block_id: None,
                    raw: lines[start..end].join("\n"),
                },
                start,
                end,
                None,
                None,
                None,
            );
            return Some(end);
        }

        None
    }

    fn parse_lines(&mut self, lines: &[&'a str]) {
        let mut i = 0usize;

        if let Some((next_i, raw_fm)) = try_parse_frontmatter(lines) {
            let id = self.next_block_id();
            self.push_block(
                Block::Frontmatter { id, raw: raw_fm },
                0,
                next_i,
                None,
                None,
                None,
            );
            i = next_i;
        }

        while i < lines.len() {
            let line = lines[i];
            let max_nested_indent = if self.in_list_context() {
                MAX_BLOCK_INDENT
            } else {
                3
            };

            if let Some(fence) = parse_fence_open_with_max_indent(line, max_nested_indent) {
                let fence_start = i;
                self.flush_paragraph();
                self.clear_col_widths();
                self.pop_numbered_for_indent(fence.indent);
                let mut code_lines = Vec::new();
                i += 1;
                while i < lines.len() {
                    if is_fence_close_with_max_indent(
                        lines[i],
                        fence.ch,
                        fence.len,
                        max_nested_indent,
                    ) {
                        i += 1;
                        break;
                    }
                    let code_line = if fence.indent > 0 {
                        strip_leading_spaces(lines[i], fence.indent)
                    } else {
                        lines[i]
                    };
                    code_lines.push(code_line);
                    i += 1;
                }
                let id = self.next_block_id();
                let (outdent, out_start) = self.take_outdent();
                let (color, bg, style_start) = self.take_style();
                self.push_block(
                    Block::Code {
                        id,
                        block_id: None,
                        source_md: None,
                        indent: (fence.indent > 0).then_some(fence.indent),
                        outdent,
                        color,
                        bg,
                        language: fence.language,
                        content: code_lines.join("\n"),
                    },
                    fence_start,
                    i,
                    out_start,
                    style_start,
                    None,
                );
                continue;
            }

            let trimmed = line.trim();

            if let Some(outdent_val) = parse_outdent_comment(trimmed) {
                self.flush_paragraph();
                self.pending_outdent = Some(outdent_val);
                self.pending_outdent_start = Some(i);
                i += 1;
                continue;
            }

            if let Some(style) = parse_style_comment(trimmed) {
                self.flush_paragraph();
                self.pending_color = style.color;
                self.pending_bg = style.bg;
                self.pending_style_start = Some(i);
                i += 1;
                continue;
            }

            if let Some(widths) = parse_col_widths_comment(trimmed) {
                self.flush_paragraph();
                self.pending_col_widths = widths;
                self.pending_col_widths_start = Some(i);
                i += 1;
                continue;
            }

            if let Some(next_i) = self.parse_math_at(lines, i, max_nested_indent) {
                i = next_i;
                continue;
            }

            if let Some(next_i) = self.parse_raw_markdown_at(lines, i) {
                i = next_i;
                continue;
            }

            if let Some((level, content)) = parse_atx_heading(line) {
                self.flush_paragraph();
                self.pending_outdent = None;
                self.pending_outdent_start = None;
                self.clear_col_widths();
                self.numbered_stack.clear();
                let (clean, block_id) = strip_trailing_block_id(&content);
                let id = self.next_block_id();
                let (color, bg, style_start) = self.take_style();
                self.push_block(
                    Block::Heading {
                        id,
                        block_id,
                        source_md: None,
                        color,
                        bg,
                        level,
                        content: clean.to_string(),
                    },
                    i,
                    i + 1,
                    None,
                    style_start,
                    None,
                );
                i += 1;
                continue;
            }

            if let Some((src, alt)) = parse_image_line(trimmed) {
                self.flush_paragraph();
                self.clear_col_widths();
                let (img_indent, _) = leading_indent(line);
                self.pop_numbered_for_indent(img_indent);
                let id = self.next_block_id();
                let (outdent, out_start) = self.take_outdent();
                let (color, bg, style_start) = self.take_style();
                self.push_block(
                    Block::Image {
                        id,
                        block_id: None,
                        source_md: None,
                        indent: (img_indent > 0).then_some(img_indent.min(12)),
                        outdent,
                        color,
                        bg,
                        src,
                        alt,
                    },
                    i,
                    i + 1,
                    out_start,
                    style_start,
                    None,
                );
                i += 1;
                continue;
            }

            if self.para_lines.is_empty() {
                if let Some(bid) = parse_standalone_block_id_line(trimmed) {
                    if self.try_attach_block_id(bid, i) {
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
                self.clear_col_widths();
                self.numbered_stack.clear();
                let id = self.next_block_id();
                let (outdent, out_start) = self.take_outdent();
                let (color, bg, style_start) = self.take_style();
                self.push_block(
                    Block::Divider {
                        id,
                        block_id: None,
                        source_md: None,
                        outdent,
                        color,
                        bg,
                    },
                    i,
                    i + 1,
                    out_start,
                    style_start,
                    None,
                );
                i += 1;
                continue;
            }

            if let Some((q_indent, first_quote)) =
                parse_quote_line_with_max_indent(line, max_nested_indent)
            {
                let q_start = i;
                self.flush_paragraph();
                self.clear_col_widths();
                self.pop_numbered_for_indent(q_indent);
                let mut quote_lines = vec![first_quote];
                i += 1;
                while i < lines.len() {
                    let next_trimmed = lines[i].trim();
                    if next_trimmed.is_empty()
                        || parse_fence_open_with_max_indent(lines[i], max_nested_indent).is_some()
                        || parse_atx_heading(lines[i]).is_some()
                        || parse_outdent_comment(next_trimmed).is_some()
                        || parse_style_comment(next_trimmed).is_some()
                        || parse_col_widths_comment(next_trimmed).is_some()
                    {
                        break;
                    }
                    if let Some((next_indent, q_line)) =
                        parse_quote_line_with_max_indent(lines[i], max_nested_indent)
                    {
                        if next_indent != q_indent {
                            break;
                        }
                        quote_lines.push(q_line);
                        i += 1;
                    } else {
                        break;
                    }
                }
                let joined = quote_lines.join("\n");
                let (clean, block_id) = strip_trailing_block_id(&joined);
                let id = self.next_block_id();
                let (outdent, out_start) = self.take_outdent();
                let (color, bg, style_start) = self.take_style();
                self.push_block(
                    Block::Quote {
                        id,
                        block_id,
                        source_md: None,
                        indent: (q_indent > 0).then_some(q_indent),
                        outdent,
                        color,
                        bg,
                        content: clean.to_string(),
                    },
                    q_start,
                    i,
                    out_start,
                    style_start,
                    None,
                );
                continue;
            }

            if let Some((indent, checked, content)) = parse_todo_line(line) {
                self.flush_paragraph();
                self.clear_col_widths();
                self.pop_numbered_for_indent(indent);
                let (clean, block_id) = strip_trailing_block_id(&content);
                let id = self.next_block_id();
                let (outdent, out_start) = self.take_outdent();
                let (color, bg, style_start) = self.take_style();
                self.push_block(
                    Block::Todo {
                        id,
                        block_id,
                        source_md: None,
                        indent: (indent > 0).then_some(indent),
                        outdent,
                        color,
                        bg,
                        checked,
                        content: clean.to_string(),
                    },
                    i,
                    i + 1,
                    out_start,
                    style_start,
                    None,
                );
                i += 1;
                continue;
            }

            if let Some((indent, content)) = parse_bullet_line(line) {
                self.flush_paragraph();
                self.clear_col_widths();
                self.pop_numbered_for_indent(indent);
                let (clean, block_id) = strip_trailing_block_id(&content);
                let id = self.next_block_id();
                let (outdent, out_start) = self.take_outdent();
                let (color, bg, style_start) = self.take_style();
                self.push_block(
                    Block::BulletList {
                        id,
                        block_id,
                        source_md: None,
                        indent: (indent > 0).then_some(indent),
                        outdent,
                        color,
                        bg,
                        content: clean.to_string(),
                    },
                    i,
                    i + 1,
                    out_start,
                    style_start,
                    None,
                );
                i += 1;
                continue;
            }

            if let Some((indent, ordinal, content)) = parse_numbered_line(line) {
                self.flush_paragraph();
                self.clear_col_widths();
                let start = self.record_numbered(indent, ordinal);
                let (clean, block_id) = strip_trailing_block_id(&content);
                let id = self.next_block_id();
                let (outdent, out_start) = self.take_outdent();
                let (color, bg, style_start) = self.take_style();
                self.push_block(
                    Block::NumberedList {
                        id,
                        block_id,
                        source_md: None,
                        indent: (indent > 0).then_some(indent),
                        start,
                        outdent,
                        color,
                        bg,
                        content: clean.to_string(),
                    },
                    i,
                    i + 1,
                    out_start,
                    style_start,
                    None,
                );
                i += 1;
                continue;
            }

            if trimmed.is_empty() {
                self.flush_paragraph();
                i += 1;
                continue;
            }

            if self.para_lines.is_empty() {
                self.para_start_line = Some(i);
                if self.in_list_context() {
                    let (p_indent, _) = leading_indent(line);
                    if p_indent >= 2 {
                        self.para_indent = Some(p_indent);
                    }
                }
            }
            self.para_end_line = Some(i + 1);
            self.para_lines.push(line);
            i += 1;
        }

        self.flush_paragraph();

        if self.blocks.is_empty() {
            let id = self.next_block_id();
            self.blocks.push(Block::Paragraph {
                id,
                block_id: None,
                source_md: None,
                indent: None,
                outdent: None,
                color: None,
                bg: None,
                content: String::new(),
            });
            self.spans.push((0, 0, true));
        }
    }
}

/// Parses Markdown lines into blocks paired with exact `start_line..end_line` spans.
pub(super) fn parse_markdown_lines_with_spans(lines: &[&str]) -> Vec<SpannedBlock> {
    let mut parser = MarkdownParser::default();
    parser.parse_lines(lines);
    let spans = parser.spans;
    parser
        .blocks
        .into_iter()
        .zip(spans)
        .map(
            |(block, (start_line, end_line, is_synthetic_empty))| SpannedBlock {
                block,
                start_line,
                end_line,
                is_synthetic_empty,
            },
        )
        .collect()
}

/// Parses a Markdown string into Skillweaver editor blocks.
pub fn parse_markdown(input: &str) -> Vec<Block> {
    let stripped = input.strip_prefix('\u{FEFF}').unwrap_or(input);
    let normalized = stripped.replace("\r\n", "\n").replace('\r', "\n");
    let lines: Vec<&str> = normalized.split('\n').collect();
    let mut parser = MarkdownParser::default();
    parser.parse_lines(&lines);
    let mut blocks = parser.blocks;
    for (block, (start_line, end_line, is_synthetic_empty)) in blocks.iter_mut().zip(parser.spans) {
        if is_synthetic_empty || start_line >= end_line || end_line > lines.len() {
            continue;
        }
        if matches!(block, Block::Frontmatter { .. } | Block::RawMarkdown { .. }) {
            continue;
        }
        if let Block::Paragraph {
            block_id: None,
            indent: None,
            outdent: None,
            color: None,
            bg: None,
            content,
            ..
        } = block
        {
            if end_line == start_line + 1 && lines[start_line] == content.as_str() {
                continue;
            }
        }
        let raw = lines[start_line..end_line].join("\n");
        let canonical = super::serializer::serialize_markdown(std::slice::from_ref(block));
        let canonical_trimmed = canonical.strip_suffix('\n').unwrap_or(&canonical);
        if raw != canonical_trimmed {
            block.set_source_md(Some(raw));
        }
    }
    blocks
}
