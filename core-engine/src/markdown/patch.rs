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

//! Byte-preserving Markdown patcher.
//!
//! When saving blocks from the editor, unchanged blocks emit their exact original bytes
//! (including blank lines, line endings, list markers, table padding, and code fence
//! options). Only edited, inserted, or renumbered blocks are serialized.

use super::parser::{is_valid_color_name, parse_markdown_lines_with_spans};
use super::serializer::{is_tight_pair_blocks, serialize_markdown};
use super::types::Block;
use std::collections::hash_map::DefaultHasher;
use std::collections::{HashMap, HashSet};
use std::hash::{Hash, Hasher};

struct SourceLine<'a> {
    text: &'a str,
    byte_start: usize,
    text_end: usize,
}

fn split_source_lines(body: &str) -> (Vec<SourceLine<'_>>, &'static str) {
    let bytes = body.as_bytes();
    let mut lines = Vec::new();
    let mut start = 0usize;
    let mut i = 0usize;
    let mut crlf_count = 0usize;
    let mut lf_count = 0usize;
    let mut ended_with_eol = false;

    while i < bytes.len() {
        match bytes[i] {
            b'\r' => {
                if i + 1 < bytes.len() && bytes[i + 1] == b'\n' {
                    lines.push(SourceLine {
                        text: &body[start..i],
                        byte_start: start,
                        text_end: i,
                    });
                    crlf_count += 1;
                    i += 2;
                } else {
                    lines.push(SourceLine {
                        text: &body[start..i],
                        byte_start: start,
                        text_end: i,
                    });
                    i += 1;
                }
                start = i;
                ended_with_eol = true;
            }
            b'\n' => {
                lines.push(SourceLine {
                    text: &body[start..i],
                    byte_start: start,
                    text_end: i,
                });
                lf_count += 1;
                i += 1;
                start = i;
                ended_with_eol = true;
            }
            _ => {
                i += 1;
            }
        }
    }

    if start < bytes.len() || ended_with_eol || lines.is_empty() {
        lines.push(SourceLine {
            text: &body[start..],
            byte_start: start,
            text_end: bytes.len(),
        });
    }

    let default_eol = if crlf_count > 0 && crlf_count >= lf_count {
        "\r\n"
    } else {
        "\n"
    };
    (lines, default_eol)
}

fn block_id_str(block: &Block) -> &str {
    match block {
        Block::Frontmatter { id, .. }
        | Block::RawMarkdown { id, .. }
        | Block::Heading { id, .. }
        | Block::Paragraph { id, .. }
        | Block::BulletList { id, .. }
        | Block::NumberedList { id, .. }
        | Block::Todo { id, .. }
        | Block::Quote { id, .. }
        | Block::Divider { id, .. }
        | Block::Code { id, .. }
        | Block::Math { id, .. }
        | Block::Image { id, .. }
        | Block::Table { id, .. } => id.as_str(),
    }
}

fn has_style_prefix(color: Option<&str>, bg: Option<&str>, outdent: Option<u8>) -> bool {
    outdent.is_some_and(|v| v > 0)
        || color.is_some_and(is_valid_color_name)
        || bg.is_some_and(is_valid_color_name)
}

fn block_list_meta(block: &Block) -> (u8, u8, bool, bool) {
    match block {
        Block::BulletList {
            indent,
            outdent,
            color,
            bg,
            ..
        } => (
            1,
            indent.unwrap_or(0).min(24),
            has_style_prefix(color.as_deref(), bg.as_deref(), *outdent),
            false,
        ),
        Block::NumberedList {
            indent,
            start,
            outdent,
            color,
            bg,
            ..
        } => (
            2,
            indent.unwrap_or(0).min(24),
            has_style_prefix(color.as_deref(), bg.as_deref(), *outdent),
            start.is_some(),
        ),
        Block::Todo {
            indent,
            outdent,
            color,
            bg,
            ..
        } => (
            3,
            indent.unwrap_or(0).min(24),
            has_style_prefix(color.as_deref(), bg.as_deref(), *outdent),
            false,
        ),
        Block::Paragraph {
            indent,
            outdent,
            color,
            bg,
            ..
        }
        | Block::Quote {
            indent,
            outdent,
            color,
            bg,
            ..
        }
        | Block::Code {
            indent,
            outdent,
            color,
            bg,
            ..
        }
        | Block::Math {
            indent,
            outdent,
            color,
            bg,
            ..
        }
        | Block::Image {
            indent,
            outdent,
            color,
            bg,
            ..
        } => (
            0,
            indent.unwrap_or(0).min(24),
            has_style_prefix(color.as_deref(), bg.as_deref(), *outdent),
            false,
        ),
        _ => (0, 0, false, false),
    }
}

fn is_tight_pair(prev: &Block, next: &Block) -> bool {
    let (_, _, has_prefix_comments, start_is_some) = block_list_meta(next);
    let force_paragraph_break =
        start_is_some && matches!(prev, Block::NumberedList { .. }) && block_list_meta(next).1 == 0;
    !has_prefix_comments && !force_paragraph_break && is_tight_pair_blocks(prev, next)
}

fn compute_numbered_ordinals<'a>(blocks: impl IntoIterator<Item = &'a Block>) -> Vec<Option<u32>> {
    let mut stack: Vec<(u8, u32)> = Vec::new();
    let mut out = Vec::new();
    for block in blocks {
        match block {
            Block::NumberedList { indent, start, .. } => {
                let blk_indent = indent.unwrap_or(0).min(24);
                while stack.last().is_some_and(|&(lvl, _)| lvl > blk_indent) {
                    stack.pop();
                }
                let num = if let Some(top) = stack.last_mut().filter(|(lvl, _)| *lvl == blk_indent)
                {
                    let next = start.unwrap_or_else(|| top.1.saturating_add(1));
                    top.1 = next;
                    next
                } else {
                    let next = start.unwrap_or(1);
                    stack.push((blk_indent, next));
                    next
                };
                out.push(Some(num));
            }
            Block::BulletList { indent, .. }
            | Block::Todo { indent, .. }
            | Block::Paragraph { indent, .. }
            | Block::Quote { indent, .. }
            | Block::Code { indent, .. }
            | Block::Math { indent, .. }
            | Block::Image { indent, .. } => {
                let blk_indent = indent.unwrap_or(0).min(24);
                if blk_indent == 0 {
                    stack.clear();
                } else {
                    while stack.last().is_some_and(|&(lvl, _)| lvl >= blk_indent) {
                        stack.pop();
                    }
                }
                out.push(None);
            }
            _ => {
                stack.clear();
                out.push(None);
            }
        }
    }
    out
}

fn blocks_semantically_eq(a: &Block, b: &Block, ignore_numbered_start: bool) -> bool {
    match (a, b) {
        (Block::Frontmatter { raw: r1, .. }, Block::Frontmatter { raw: r2, .. }) => r1 == r2,
        (
            Block::RawMarkdown {
                block_id: bi1,
                raw: r1,
                ..
            },
            Block::RawMarkdown {
                block_id: bi2,
                raw: r2,
                ..
            },
        ) => bi1 == bi2 && r1 == r2,
        (
            Block::Heading {
                block_id: bi1,
                color: c1,
                bg: bg1,
                level: l1,
                content: t1,
                ..
            },
            Block::Heading {
                block_id: bi2,
                color: c2,
                bg: bg2,
                level: l2,
                content: t2,
                ..
            },
        ) => bi1 == bi2 && c1 == c2 && bg1 == bg2 && l1 == l2 && t1 == t2,
        (
            Block::Paragraph {
                block_id: bi1,
                indent: i1,
                outdent: o1,
                color: c1,
                bg: bg1,
                content: t1,
                ..
            },
            Block::Paragraph {
                block_id: bi2,
                indent: i2,
                outdent: o2,
                color: c2,
                bg: bg2,
                content: t2,
                ..
            },
        )
        | (
            Block::BulletList {
                block_id: bi1,
                indent: i1,
                outdent: o1,
                color: c1,
                bg: bg1,
                content: t1,
                ..
            },
            Block::BulletList {
                block_id: bi2,
                indent: i2,
                outdent: o2,
                color: c2,
                bg: bg2,
                content: t2,
                ..
            },
        )
        | (
            Block::Quote {
                block_id: bi1,
                indent: i1,
                outdent: o1,
                color: c1,
                bg: bg1,
                content: t1,
                ..
            },
            Block::Quote {
                block_id: bi2,
                indent: i2,
                outdent: o2,
                color: c2,
                bg: bg2,
                content: t2,
                ..
            },
        ) => bi1 == bi2 && i1 == i2 && o1 == o2 && c1 == c2 && bg1 == bg2 && t1 == t2,
        (
            Block::NumberedList {
                block_id: bi1,
                indent: i1,
                start: s1,
                outdent: o1,
                color: c1,
                bg: bg1,
                content: t1,
                ..
            },
            Block::NumberedList {
                block_id: bi2,
                indent: i2,
                start: s2,
                outdent: o2,
                color: c2,
                bg: bg2,
                content: t2,
                ..
            },
        ) => {
            bi1 == bi2
                && i1 == i2
                && (ignore_numbered_start || s1 == s2)
                && o1 == o2
                && c1 == c2
                && bg1 == bg2
                && t1 == t2
        }
        (
            Block::Todo {
                block_id: bi1,
                indent: i1,
                outdent: o1,
                color: c1,
                bg: bg1,
                checked: ch1,
                content: t1,
                ..
            },
            Block::Todo {
                block_id: bi2,
                indent: i2,
                outdent: o2,
                color: c2,
                bg: bg2,
                checked: ch2,
                content: t2,
                ..
            },
        ) => bi1 == bi2 && i1 == i2 && o1 == o2 && c1 == c2 && bg1 == bg2 && ch1 == ch2 && t1 == t2,
        (
            Block::Divider {
                block_id: bi1,
                outdent: o1,
                color: c1,
                bg: bg1,
                ..
            },
            Block::Divider {
                block_id: bi2,
                outdent: o2,
                color: c2,
                bg: bg2,
                ..
            },
        ) => bi1 == bi2 && o1 == o2 && c1 == c2 && bg1 == bg2,
        (
            Block::Code {
                block_id: bi1,
                indent: i1,
                outdent: o1,
                color: c1,
                bg: bg1,
                language: l1,
                content: t1,
                ..
            },
            Block::Code {
                block_id: bi2,
                indent: i2,
                outdent: o2,
                color: c2,
                bg: bg2,
                language: l2,
                content: t2,
                ..
            },
        ) => bi1 == bi2 && i1 == i2 && o1 == o2 && c1 == c2 && bg1 == bg2 && l1 == l2 && t1 == t2,
        (
            Block::Math {
                block_id: bi1,
                indent: i1,
                outdent: o1,
                color: c1,
                bg: bg1,
                inline_delim: d1,
                content: t1,
                ..
            },
            Block::Math {
                block_id: bi2,
                indent: i2,
                outdent: o2,
                color: c2,
                bg: bg2,
                inline_delim: d2,
                content: t2,
                ..
            },
        ) => bi1 == bi2 && i1 == i2 && o1 == o2 && c1 == c2 && bg1 == bg2 && d1 == d2 && t1 == t2,
        (
            Block::Image {
                block_id: bi1,
                indent: i1,
                outdent: o1,
                color: c1,
                bg: bg1,
                src: s1,
                alt: a1,
                ..
            },
            Block::Image {
                block_id: bi2,
                indent: i2,
                outdent: o2,
                color: c2,
                bg: bg2,
                src: s2,
                alt: a2,
                ..
            },
        ) => bi1 == bi2 && i1 == i2 && o1 == o2 && c1 == c2 && bg1 == bg2 && s1 == s2 && a1 == a2,
        (
            Block::Table {
                block_id: bi1,
                outdent: o1,
                color: c1,
                bg: bg1,
                alignments: a1,
                col_widths: w1,
                rows: r1,
                ..
            },
            Block::Table {
                block_id: bi2,
                outdent: o2,
                color: c2,
                bg: bg2,
                alignments: a2,
                col_widths: w2,
                rows: r2,
                ..
            },
        ) => bi1 == bi2 && o1 == o2 && c1 == c2 && bg1 == bg2 && a1 == a2 && w1 == w2 && r1 == r2,
        _ => false,
    }
}

fn block_content_hash(block: &Block) -> u64 {
    let mut h = DefaultHasher::new();
    std::mem::discriminant(block).hash(&mut h);
    match block {
        Block::Frontmatter { raw, .. } => raw.hash(&mut h),
        Block::RawMarkdown { block_id, raw, .. } => {
            block_id.hash(&mut h);
            raw.hash(&mut h);
        }
        Block::Heading {
            block_id,
            color,
            bg,
            level,
            content,
            ..
        } => {
            block_id.hash(&mut h);
            color.hash(&mut h);
            bg.hash(&mut h);
            level.hash(&mut h);
            content.hash(&mut h);
        }
        Block::Paragraph {
            block_id,
            indent,
            outdent,
            color,
            bg,
            content,
            ..
        }
        | Block::BulletList {
            block_id,
            indent,
            outdent,
            color,
            bg,
            content,
            ..
        }
        | Block::Quote {
            block_id,
            indent,
            outdent,
            color,
            bg,
            content,
            ..
        } => {
            block_id.hash(&mut h);
            indent.hash(&mut h);
            outdent.hash(&mut h);
            color.hash(&mut h);
            bg.hash(&mut h);
            content.hash(&mut h);
        }
        Block::NumberedList {
            block_id,
            indent,
            outdent,
            color,
            bg,
            content,
            ..
        } => {
            // Intentionally ignore `start` so renumbered items still match their original bytes.
            block_id.hash(&mut h);
            indent.hash(&mut h);
            outdent.hash(&mut h);
            color.hash(&mut h);
            bg.hash(&mut h);
            content.hash(&mut h);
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
            block_id.hash(&mut h);
            indent.hash(&mut h);
            outdent.hash(&mut h);
            color.hash(&mut h);
            bg.hash(&mut h);
            checked.hash(&mut h);
            content.hash(&mut h);
        }
        Block::Divider {
            block_id,
            outdent,
            color,
            bg,
            ..
        } => {
            block_id.hash(&mut h);
            outdent.hash(&mut h);
            color.hash(&mut h);
            bg.hash(&mut h);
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
            block_id.hash(&mut h);
            indent.hash(&mut h);
            outdent.hash(&mut h);
            color.hash(&mut h);
            bg.hash(&mut h);
            language.hash(&mut h);
            content.hash(&mut h);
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
            block_id.hash(&mut h);
            indent.hash(&mut h);
            outdent.hash(&mut h);
            color.hash(&mut h);
            bg.hash(&mut h);
            inline_delim.hash(&mut h);
            content.hash(&mut h);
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
            block_id.hash(&mut h);
            indent.hash(&mut h);
            outdent.hash(&mut h);
            color.hash(&mut h);
            bg.hash(&mut h);
            src.hash(&mut h);
            alt.hash(&mut h);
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
            block_id.hash(&mut h);
            outdent.hash(&mut h);
            color.hash(&mut h);
            bg.hash(&mut h);
            alignments.hash(&mut h);
            col_widths.hash(&mut h);
            rows.hash(&mut h);
        }
    }
    h.finish()
}

fn validated_source_md(
    block: &Block,
    effective_ordinal: Option<u32>,
    default_eol: &str,
) -> Option<String> {
    let raw = block.source_md()?;
    if raw.is_empty() {
        return None;
    }
    let normalized = raw.replace("\r\n", "\n").replace('\r', "\n");
    let lines: Vec<&str> = normalized.split('\n').collect();
    let spans = parse_markdown_lines_with_spans(&lines);
    if spans.len() != 1 || spans[0].is_synthetic_empty {
        return None;
    }
    let is_numbered = matches!(block, Block::NumberedList { .. });
    if !blocks_semantically_eq(&spans[0].block, block, is_numbered) {
        return None;
    }
    let out = if let (true, Some(ord)) = (is_numbered, effective_ordinal) {
        rewrite_numbered_ordinal(&normalized, ord)?
    } else {
        normalized
    };
    if default_eol == "\r\n" {
        Some(out.replace('\n', "\r\n"))
    } else {
        Some(out)
    }
}

fn serialize_single_block(
    block: &Block,
    effective_ordinal: Option<u32>,
    default_eol: &str,
) -> String {
    if let Some(preserved) = validated_source_md(block, effective_ordinal, default_eol) {
        return preserved;
    }
    let mut owned;
    let target = if let (Block::NumberedList { .. }, Some(ord)) = (block, effective_ordinal) {
        owned = block.clone();
        if let Block::NumberedList { start, .. } = &mut owned {
            *start = Some(ord);
        }
        &owned
    } else {
        block
    };
    let s = serialize_markdown(std::slice::from_ref(target));
    let trimmed = s.strip_suffix('\n').unwrap_or(&s);
    if default_eol == "\r\n" {
        trimmed.replace('\n', "\r\n")
    } else {
        trimmed.to_string()
    }
}

fn rewrite_numbered_ordinal(raw_block: &str, new_ordinal: u32) -> Option<String> {
    let bytes = raw_block.as_bytes();
    let mut pos = 0usize;
    // Skip any leading HTML comment prefix lines (`<!-- outdent:... -->`, `<!-- style:... -->`).
    while pos < bytes.len() {
        let line_end = bytes[pos..]
            .iter()
            .position(|&b| b == b'\n' || b == b'\r')
            .map(|rel| pos + rel)
            .unwrap_or(bytes.len());
        let line = &raw_block[pos..line_end];
        if line.trim().starts_with("<!--") && line.trim().ends_with("-->") {
            pos = line_end;
            if pos < bytes.len() && bytes[pos] == b'\r' {
                pos += 1;
            }
            if pos < bytes.len() && bytes[pos] == b'\n' {
                pos += 1;
            }
            continue;
        }
        break;
    }
    while pos < bytes.len() && (bytes[pos] == b' ' || bytes[pos] == b'\t') {
        pos += 1;
    }
    let digit_start = pos;
    while pos < bytes.len() && bytes[pos].is_ascii_digit() {
        pos += 1;
    }
    if pos == digit_start || pos >= bytes.len() || bytes[pos] != b'.' {
        return None;
    }
    let mut out = String::with_capacity(raw_block.len() + 4);
    out.push_str(&raw_block[..digit_start]);
    out.push_str(&new_ordinal.to_string());
    out.push_str(&raw_block[pos..]);
    Some(out)
}

#[derive(Clone, Copy, Debug)]
enum MatchKind {
    /// Unchanged content & ordinal (or renumbered item) keeping original bytes.
    Keep {
        old_idx: usize,
        moved: bool,
        new_ordinal: Option<u32>,
    },
    /// Content changed, paired 1-to-1 with an old slot to preserve surrounding separators.
    Replace { old_idx: usize },
    /// Newly inserted block.
    Insert,
}

fn lis_pairs(pairs: &[(usize, usize)]) -> Vec<(usize, usize)> {
    if pairs.is_empty() {
        return Vec::new();
    }
    // pairs are sorted by new_idx ascending; compute LIS on old_idx.
    let mut tails_val: Vec<usize> = Vec::new();
    let mut tails_pos: Vec<usize> = Vec::new();
    let mut prev: Vec<Option<usize>> = vec![None; pairs.len()];

    for (idx, &(old_idx, _)) in pairs.iter().enumerate() {
        let pos = tails_val.partition_point(|&v| v < old_idx);
        if pos == tails_val.len() {
            tails_val.push(old_idx);
            tails_pos.push(idx);
        } else {
            tails_val[pos] = old_idx;
            tails_pos[pos] = idx;
        }
        if pos > 0 {
            prev[idx] = Some(tails_pos[pos - 1]);
        }
    }

    let mut result = Vec::new();
    let mut cur = tails_pos.last().copied();
    while let Some(idx) = cur {
        result.push(pairs[idx]);
        cur = prev[idx];
    }
    result.reverse();
    result
}

fn has_blank_line(sep: &str) -> bool {
    let bytes = sep.as_bytes();
    let mut newlines = 0usize;
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'\r' {
            newlines += 1;
            if i + 1 < bytes.len() && bytes[i + 1] == b'\n' {
                i += 2;
            } else {
                i += 1;
            }
        } else if bytes[i] == b'\n' {
            newlines += 1;
            i += 1;
        } else {
            i += 1;
        }
        if newlines >= 2 {
            return true;
        }
    }
    false
}

fn separator_is_safe(sep: &str, prev: &Block, next: &Block) -> bool {
    if !sep.contains('\n') && !sep.contains('\r') {
        return false;
    }
    if is_tight_pair(prev, next) {
        true
    } else {
        has_blank_line(sep)
    }
}

fn adjacent_separator_is_safe(
    sep: &str,
    m_prev: MatchKind,
    m_next: MatchKind,
    prev: &Block,
    next: &Block,
) -> bool {
    if has_blank_line(sep) {
        return true;
    }
    if matches!(
        (m_prev, m_next),
        (
            MatchKind::Keep { moved: false, .. },
            MatchKind::Keep { moved: false, .. }
        )
    ) {
        return true;
    }
    if !sep.contains('\n') && !sep.contains('\r') {
        return false;
    }
    if is_tight_pair(prev, next) {
        return true;
    }
    // Preserve single line breaks after headings when only text is edited,
    // while preventing adjacent paragraphs, quotes, dividers, tables, raw blocks,
    // or list items followed by unindented paragraphs from merging on re-parse.
    if matches!(prev, Block::Heading { .. }) {
        return !matches!(next, Block::RawMarkdown { .. });
    }
    !matches!(
        (prev, next),
        (Block::Paragraph { .. }, Block::Paragraph { .. })
            | (Block::Paragraph { .. }, Block::Divider { .. })
            | (Block::Quote { .. }, Block::Quote { .. })
            | (
                Block::Table { .. },
                Block::Table { .. } | Block::Paragraph { .. }
            )
            | (Block::RawMarkdown { .. }, _)
            | (
                Block::BulletList { .. } | Block::NumberedList { .. } | Block::Todo { .. },
                Block::Paragraph { .. }
            )
    ) && !matches!(
        (prev, next),
        (
            Block::Quote {
                indent: Some(ind), ..
            },
            Block::Paragraph { .. }
        ) if *ind >= 4
    )
}

fn is_plain_empty_paragraph(block: &Block) -> bool {
    matches!(
        block,
        Block::Paragraph {
            block_id: None,
            indent: None,
            outdent: None,
            color: None,
            bg: None,
            content,
            ..
        } if content.is_empty()
    )
}

/// Patches `original_md` so that only blocks changed in `new_blocks` change bytes.
pub fn patch_markdown(original_md: &str, new_blocks: &[Block]) -> String {
    let (bom, body) = match original_md.strip_prefix('\u{FEFF}') {
        Some(rest) => ("\u{FEFF}", rest),
        None => ("", original_md),
    };

    let (lines, default_eol) = split_source_lines(body);
    let line_texts: Vec<&str> = lines.iter().map(|l| l.text).collect();
    let old_spans = parse_markdown_lines_with_spans(&line_texts);

    if old_spans.len() == 1 && old_spans[0].is_synthetic_empty {
        if new_blocks.is_empty()
            || (new_blocks.len() == 1 && is_plain_empty_paragraph(&new_blocks[0]))
        {
            return original_md.to_string();
        }
        if new_blocks.iter().any(|b| b.source_md().is_some()) {
            let new_ordinals = compute_numbered_ordinals(new_blocks);
            let mut out = String::with_capacity(original_md.len() + 64);
            out.push_str(bom);
            for (j, block) in new_blocks.iter().enumerate() {
                out.push_str(&serialize_single_block(block, new_ordinals[j], default_eol));
                if j + 1 < new_blocks.len() {
                    if is_tight_pair(block, &new_blocks[j + 1]) {
                        out.push_str(default_eol);
                    } else {
                        out.push_str(default_eol);
                        out.push_str(default_eol);
                    }
                }
            }
            out.push_str(default_eol);
            return out;
        }
        let mut s = serialize_markdown(new_blocks);
        if default_eol == "\r\n" {
            s = s.replace('\n', "\r\n");
        }
        return format!("{bom}{s}");
    }

    if new_blocks.is_empty() {
        return bom.to_string();
    }

    let old_n = old_spans.len();
    let new_n = new_blocks.len();

    // Extract exact raw slices for every old block and the bytes between them.
    let leading_bytes = &body[..lines[old_spans[0].start_line].byte_start];
    let mut old_block_bytes: Vec<&str> = Vec::with_capacity(old_n);
    let mut old_sep_after: Vec<&str> = Vec::with_capacity(old_n);
    for (k, sp) in old_spans.iter().enumerate() {
        let start_b = lines[sp.start_line].byte_start;
        let last_line = sp.end_line.saturating_sub(1).max(sp.start_line);
        let text_end_b = lines[last_line].text_end;
        old_block_bytes.push(&body[start_b..text_end_b]);
        let next_start_b = if k + 1 < old_n {
            lines[old_spans[k + 1].start_line].byte_start
        } else {
            body.len()
        };
        old_sep_after.push(&body[text_end_b..next_start_b]);
    }

    let old_blocks: Vec<&Block> = old_spans.iter().map(|s| &s.block).collect();
    let old_ordinals = compute_numbered_ordinals(old_blocks.iter().copied());
    let new_ordinals = compute_numbered_ordinals(new_blocks.iter());

    // Fast path: match identical prefix & suffix in O(N) without hashing.
    let mut prefix = 0usize;
    while prefix < old_n
        && prefix < new_n
        && old_ordinals[prefix] == new_ordinals[prefix]
        && blocks_semantically_eq(old_blocks[prefix], &new_blocks[prefix], false)
    {
        // When runtime block IDs differ (e.g. first of two identical paragraphs was deleted),
        // stop prefix trimming so the gap matcher can align the surviving block by its ID.
        if block_id_str(old_blocks[prefix]) != block_id_str(&new_blocks[prefix]) {
            break;
        }
        prefix += 1;
    }

    if prefix == old_n && prefix == new_n {
        return original_md.to_string();
    }

    let mut suffix = 0usize;
    while suffix < (old_n - prefix)
        && suffix < (new_n - prefix)
        && old_ordinals[old_n - 1 - suffix] == new_ordinals[new_n - 1 - suffix]
        && blocks_semantically_eq(
            old_blocks[old_n - 1 - suffix],
            &new_blocks[new_n - 1 - suffix],
            false,
        )
    {
        if block_id_str(old_blocks[old_n - 1 - suffix])
            != block_id_str(&new_blocks[new_n - 1 - suffix])
        {
            break;
        }
        suffix += 1;
    }

    let mut matches: Vec<MatchKind> = vec![MatchKind::Insert; new_n];
    let mut old_used: Vec<bool> = vec![false; old_n];

    for i in 0..prefix {
        matches[i] = MatchKind::Keep {
            old_idx: i,
            moved: false,
            new_ordinal: None,
        };
        old_used[i] = true;
    }
    for s in 0..suffix {
        let oi = old_n - 1 - s;
        let ni = new_n - 1 - s;
        matches[ni] = MatchKind::Keep {
            old_idx: oi,
            moved: false,
            new_ordinal: None,
        };
        old_used[oi] = true;
    }

    let old_mid_end = old_n - suffix;
    let new_mid_end = new_n - suffix;

    if prefix < old_mid_end && prefix < new_mid_end {
        // Precompute hashes only for the changed middle slice.
        let mut old_hashes: HashMap<u64, Vec<usize>> = HashMap::new();
        for (oi, blk) in old_blocks.iter().enumerate().take(old_mid_end).skip(prefix) {
            old_hashes
                .entry(block_content_hash(blk))
                .or_default()
                .push(oi);
        }
        let mut new_hash_counts: HashMap<u64, usize> = HashMap::new();
        let mut new_hashes: Vec<u64> = Vec::with_capacity(new_mid_end - prefix);
        for blk in &new_blocks[prefix..new_mid_end] {
            let h = block_content_hash(blk);
            new_hashes.push(h);
            *new_hash_counts.entry(h).or_insert(0) += 1;
        }

        // Patience-style anchors: unique content hash present once on each side.
        let mut unique_pairs: Vec<(usize, usize)> = Vec::new();
        for (offset, &h) in new_hashes.iter().enumerate() {
            let ni = prefix + offset;
            if new_hash_counts.get(&h) == Some(&1) {
                if let Some(os) = old_hashes.get(&h) {
                    if os.len() == 1
                        && blocks_semantically_eq(old_blocks[os[0]], &new_blocks[ni], true)
                    {
                        unique_pairs.push((os[0], ni));
                    }
                }
            }
        }
        let anchors = lis_pairs(&unique_pairs);
        let mut sub_bounds: Vec<(usize, usize, usize, usize)> = Vec::new();
        let mut prev_o = prefix;
        let mut prev_n = prefix;
        for (ao, an) in anchors {
            sub_bounds.push((prev_o, ao, prev_n, an));
            let renumbered = old_ordinals[ao] != new_ordinals[an];
            matches[an] = MatchKind::Keep {
                old_idx: ao,
                moved: false,
                new_ordinal: if renumbered { new_ordinals[an] } else { None },
            };
            old_used[ao] = true;
            prev_o = ao + 1;
            prev_n = an + 1;
        }
        sub_bounds.push((prev_o, old_mid_end, prev_n, new_mid_end));

        // Within each gap between anchors, match identical blocks (including duplicates) in order.
        for &(go_start, go_end, gn_start, gn_end) in &sub_bounds {
            if go_start >= go_end || gn_start >= gn_end {
                continue;
            }
            // Trim matching prefix/suffix inside gap (allowing numbered list renumbering).
            let mut gp = 0usize;
            while gp < (go_end - go_start)
                && gp < (gn_end - gn_start)
                && blocks_semantically_eq(
                    old_blocks[go_start + gp],
                    &new_blocks[gn_start + gp],
                    true,
                )
            {
                let oi = go_start + gp;
                let ni = gn_start + gp;
                let renumbered = old_ordinals[oi] != new_ordinals[ni];
                matches[ni] = MatchKind::Keep {
                    old_idx: oi,
                    moved: false,
                    new_ordinal: if renumbered { new_ordinals[ni] } else { None },
                };
                old_used[oi] = true;
                gp += 1;
            }
            let mut gs = 0usize;
            while gs < (go_end - go_start - gp)
                && gs < (gn_end - gn_start - gp)
                && blocks_semantically_eq(
                    old_blocks[go_end - 1 - gs],
                    &new_blocks[gn_end - 1 - gs],
                    true,
                )
            {
                let oi = go_end - 1 - gs;
                let ni = gn_end - 1 - gs;
                let renumbered = old_ordinals[oi] != new_ordinals[ni];
                matches[ni] = MatchKind::Keep {
                    old_idx: oi,
                    moved: false,
                    new_ordinal: if renumbered { new_ordinals[ni] } else { None },
                };
                old_used[oi] = true;
                gs += 1;
            }

            // Runtime-ID exact match inside the remaining sub-gap (helps when duplicate paragraphs exist).
            let mut old_by_id: HashMap<&str, usize> = HashMap::new();
            for oi in (go_start + gp)..(go_end - gs) {
                if !old_used[oi] {
                    old_by_id.insert(block_id_str(old_blocks[oi]), oi);
                }
            }
            for ni in (gn_start + gp)..(gn_end - gs) {
                if !matches!(matches[ni], MatchKind::Insert) {
                    continue;
                }
                if let Some(&oi) = old_by_id.get(block_id_str(&new_blocks[ni])) {
                    if !old_used[oi]
                        && blocks_semantically_eq(old_blocks[oi], &new_blocks[ni], true)
                    {
                        let renumbered = old_ordinals[oi] != new_ordinals[ni];
                        matches[ni] = MatchKind::Keep {
                            old_idx: oi,
                            moved: false,
                            new_ordinal: if renumbered { new_ordinals[ni] } else { None },
                        };
                        old_used[oi] = true;
                    }
                }
            }
        }

        // Cross-gap move detection for still-unmatched blocks (by runtime id first, then hash).
        let mut unused_old_by_id: HashMap<&str, usize> = HashMap::new();
        let mut unused_old_by_hash: HashMap<u64, Vec<usize>> = HashMap::new();
        for oi in prefix..old_mid_end {
            if !old_used[oi] {
                unused_old_by_id.insert(block_id_str(old_blocks[oi]), oi);
                unused_old_by_hash
                    .entry(block_content_hash(old_blocks[oi]))
                    .or_default()
                    .push(oi);
            }
        }
        for ni in prefix..new_mid_end {
            if !matches!(matches[ni], MatchKind::Insert) {
                continue;
            }
            if let Some(&oi) = unused_old_by_id.get(block_id_str(&new_blocks[ni])) {
                if !old_used[oi] && blocks_semantically_eq(old_blocks[oi], &new_blocks[ni], true) {
                    let renumbered = old_ordinals[oi] != new_ordinals[ni];
                    matches[ni] = MatchKind::Keep {
                        old_idx: oi,
                        moved: true,
                        new_ordinal: if renumbered { new_ordinals[ni] } else { None },
                    };
                    old_used[oi] = true;
                    continue;
                }
            }
            let h = new_hashes[ni - prefix];
            if let Some(cands) = unused_old_by_hash.get_mut(&h) {
                if let Some(pos) = cands.iter().position(|&oi| {
                    !old_used[oi] && blocks_semantically_eq(old_blocks[oi], &new_blocks[ni], true)
                }) {
                    let oi = cands.remove(pos);
                    let renumbered = old_ordinals[oi] != new_ordinals[ni];
                    matches[ni] = MatchKind::Keep {
                        old_idx: oi,
                        moved: true,
                        new_ordinal: if renumbered { new_ordinals[ni] } else { None },
                    };
                    old_used[oi] = true;
                }
            }
        }

        // Pair 1-to-1 unmatched replaced blocks inside sub-gaps so they inherit exact surrounding separators.
        let mut paired_old: HashSet<usize> = HashSet::new();
        for &(go_start, go_end, gn_start, gn_end) in &sub_bounds {
            let rem_o: Vec<usize> = (go_start..go_end).filter(|&oi| !old_used[oi]).collect();
            let rem_n: Vec<usize> = (gn_start..gn_end)
                .filter(|&ni| matches!(matches[ni], MatchKind::Insert))
                .collect();
            if rem_o.len() == rem_n.len() && !rem_o.is_empty() {
                for (oi, ni) in rem_o.into_iter().zip(rem_n) {
                    if !paired_old.contains(&oi) {
                        matches[ni] = MatchKind::Replace { old_idx: oi };
                        old_used[oi] = true;
                        paired_old.insert(oi);
                    }
                }
            }
        }
        // Final fallback: if the whole middle slice has equal unmatched counts (e.g., moved + edited).
        let rem_o: Vec<usize> = (prefix..old_mid_end).filter(|&oi| !old_used[oi]).collect();
        let rem_n: Vec<usize> = (prefix..new_mid_end)
            .filter(|&ni| matches!(matches[ni], MatchKind::Insert))
            .collect();
        if rem_o.len() == 1 && rem_n.len() == 1 {
            matches[rem_n[0]] = MatchKind::Replace { old_idx: rem_o[0] };
        }
    }

    // Emit patched Markdown.
    let mut out = String::with_capacity(original_md.len() + 64);
    out.push_str(bom);
    if !leading_bytes.is_empty() {
        out.push_str(leading_bytes);
    }

    let origin_info = |m: MatchKind| -> Option<(usize, bool)> {
        match m {
            MatchKind::Keep { old_idx, moved, .. } => Some((old_idx, moved)),
            MatchKind::Replace { old_idx } => Some((old_idx, false)),
            MatchKind::Insert => None,
        }
    };

    for (j, block) in new_blocks.iter().enumerate() {
        match matches[j] {
            MatchKind::Keep {
                old_idx,
                new_ordinal,
                ..
            } => {
                if let Some(ord) = new_ordinal {
                    if let Some(rewritten) = rewrite_numbered_ordinal(old_block_bytes[old_idx], ord)
                    {
                        out.push_str(&rewritten);
                    } else {
                        out.push_str(&serialize_single_block(block, Some(ord), default_eol));
                    }
                } else {
                    out.push_str(old_block_bytes[old_idx]);
                }
            }
            MatchKind::Replace { .. } | MatchKind::Insert => {
                out.push_str(&serialize_single_block(block, new_ordinals[j], default_eol));
            }
        }

        if j + 1 < new_n {
            let cur_o = origin_info(matches[j]);
            let next_o = origin_info(matches[j + 1]);
            match (cur_o, next_o) {
                (Some((oa, false)), Some((ob, false))) if ob == oa + 1 => {
                    // Strictly adjacent blocks from original file: keep exact separator bytes
                    // unless a block replacement made a single-newline separator unsafe.
                    if adjacent_separator_is_safe(
                        old_sep_after[oa],
                        matches[j],
                        matches[j + 1],
                        block,
                        &new_blocks[j + 1],
                    ) {
                        out.push_str(old_sep_after[oa]);
                    } else {
                        out.push_str(default_eol);
                        out.push_str(default_eol);
                    }
                }
                (Some((oa, false)), Some((ob, false)))
                    if ob > oa + 1
                        && separator_is_safe(old_sep_after[oa], block, &new_blocks[j + 1]) =>
                {
                    out.push_str(old_sep_after[oa]);
                }
                _ => {
                    if is_tight_pair(block, &new_blocks[j + 1]) {
                        out.push_str(default_eol);
                    } else {
                        out.push_str(default_eol);
                        out.push_str(default_eol);
                    }
                }
            }
        }
    }

    // Trailing separator / final newline: preserve exact original EOF bytes only when the
    // final block actually stayed at EOF; otherwise keep whether the original ended in a newline.
    let last_m = matches[new_n - 1];
    match origin_info(last_m) {
        Some((ol, false)) if ol == old_n - 1 => out.push_str(old_sep_after[ol]),
        _ => {
            if !old_sep_after[old_n - 1].is_empty() {
                out.push_str(default_eol);
            }
        }
    }

    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::markdown::parse_markdown;

    #[test]
    fn f4_checks_js_md_fixture_changes_only_edited_paragraph() {
        let md = [
            "---",
            "title: Round trip",
            "---",
            "",
            "# Title",
            "text directly under",
            "",
            "alpha paragraph",
            "",
            "| A | B |",
            "| --- | --- |",
            "| 1 | 2 | KEEP CELL |",
            "",
            "```js title=\"app.js\" {1,3}",
            "let a;",
            "```",
            "",
            "~~~text",
            "x",
            "~~~",
            "",
            "1. one",
            "\t- tab child",
            "2. two",
            "",
            "* star",
            "",
            "- [X] done",
            "",
            "- loose a",
            "",
            "- loose b",
            "",
            "![[photo.png|300]]",
            "",
            "",
            "last line",
        ]
        .join("\r\n");

        let mut blocks = parse_markdown(&md);
        // Unedited round-trip is exact byte-for-byte.
        assert_eq!(patch_markdown(&md, &blocks), md);

        for b in &mut blocks {
            if let Block::Paragraph { content, .. } = b {
                if content == "alpha paragraph" {
                    content.push_str(" EDIT1");
                }
            }
        }
        let expected = md.replace("alpha paragraph", "alpha paragraph EDIT1");
        assert_eq!(patch_markdown(&md, &blocks), expected);
    }

    #[test]
    fn f4_preserves_plus_list_four_dash_rule_and_double_space_heading() {
        let md = "#  - 2,500 Km Coastline\n\n+ 10010101\n+ 100010\n\n----\n\nfirst paragraph\nsecond paragraph\n";
        let mut blocks = parse_markdown(md);
        for b in &mut blocks {
            if let Block::Paragraph { content, .. } = b {
                content.push('!');
            }
        }
        let expected = md.replace("second paragraph", "second paragraph!");
        assert_eq!(patch_markdown(md, &blocks), expected);
    }

    #[test]
    fn f4_identical_paragraphs_edit_second_and_delete_first() {
        let md = "same\n\n  \n\nsame\r\n";
        let mut blocks = parse_markdown(md);
        assert_eq!(blocks.len(), 2);
        // Edit second copy: keep first copy and exact odd blank-line separator.
        if let Block::Paragraph { content, .. } = &mut blocks[1] {
            *content = "edited".to_string();
        }
        assert_eq!(patch_markdown(md, &blocks), "same\n\n  \n\nedited\r\n");

        // Delete first copy: keep second copy with its original line ending.
        let blocks2 = parse_markdown(md);
        assert_eq!(patch_markdown(md, &[blocks2[1].clone()]), "same\r\n");
    }

    #[test]
    fn f4_moving_block_from_eof_with_no_newline_never_glues_neighbors() {
        let md = "first\n\nsecond\n\nlast";
        let blocks = parse_markdown(md);
        let reordered = vec![blocks[2].clone(), blocks[0].clone(), blocks[1].clone()];
        let out = patch_markdown(md, &reordered);
        assert_eq!(out, "last\n\nfirst\n\nsecond");
    }

    #[test]
    fn f4_split_and_merge_paragraph() {
        let md = "one two\r\n\r\nuntouched\r\n";
        let orig = parse_markdown(md);
        let split = vec![
            Block::Paragraph {
                id: "new-a".into(),
                block_id: None,
                source_md: None,
                indent: None,
                outdent: None,
                color: None,
                bg: None,
                content: "one".into(),
            },
            Block::Paragraph {
                id: "new-b".into(),
                block_id: None,
                source_md: None,
                indent: None,
                outdent: None,
                color: None,
                bg: None,
                content: "two".into(),
            },
            orig[1].clone(),
        ];
        assert_eq!(
            patch_markdown(md, &split),
            "one\r\n\r\ntwo\r\n\r\nuntouched\r\n"
        );
        let merged = vec![orig[0].clone(), orig[1].clone()];
        assert_eq!(
            patch_markdown(&patch_markdown(md, &split), &merged),
            "one two\r\n\r\nuntouched\r\n"
        );
    }

    #[test]
    fn f4_numbered_list_insert_renumbers_only_following_items() {
        let md = "intro\r\n\r\n1. alpha\r\n2. beta\r\n\r\ntail";
        let mut blocks = parse_markdown(md);
        blocks.insert(
            2,
            Block::NumberedList {
                id: "new-item".into(),
                block_id: None,
                source_md: None,
                indent: None,
                start: None,
                outdent: None,
                color: None,
                bg: None,
                content: "middle".into(),
            },
        );
        let out = patch_markdown(md, &blocks);
        assert_eq!(
            out,
            "intro\r\n\r\n1. alpha\r\n2. middle\r\n3. beta\r\n\r\ntail"
        );
    }

    #[test]
    fn f4_bom_mixed_eol_and_no_final_newline() {
        let md = "\u{FEFF}# Head\r\n\r\npara a\n\npara b";
        let mut blocks = parse_markdown(md);
        assert_eq!(patch_markdown(md, &blocks), md);
        if let Block::Paragraph { content, .. } = &mut blocks[1] {
            *content = "para a edited".into();
        }
        assert_eq!(
            patch_markdown(md, &blocks),
            "\u{FEFF}# Head\r\n\r\npara a edited\n\npara b"
        );
    }

    #[test]
    fn f4_editing_wide_table_and_code_fence_keeps_extra_cells_and_info_string() {
        let md = "| A | B |\n| --- | --- |\n| 1 | 2 | EXTRA |\n\n```js title=\"x.js\" {1}\nlet a = 1;\n```\n";
        let mut blocks = parse_markdown(md);
        if let Block::Table { rows, .. } = &mut blocks[0] {
            rows[1][0] = "9".into();
        }
        if let Block::Code { content, .. } = &mut blocks[1] {
            *content = "let a = 2;".into();
        }
        let out = patch_markdown(md, &blocks);
        assert!(out.contains("EXTRA"));
        assert!(out.contains("| 9 | 2 | EXTRA |"));
        assert!(out.contains("```js title=\"x.js\" {1}"));
        assert!(out.contains("let a = 2;"));
    }

    #[test]
    fn undo_after_delete_and_save_preserves_exact_original_source_md() {
        let cases = [
            "![[p.png]]",
            "![[p.png|300]]",
            "![a](p.png)",
            "![a](<my p.png>)",
            "![My caption](p.png)",
            "![[p.png|My caption]]",
            "***",
            "* item",
            "+ item",
            "~~~ code\nlet x = 1;\n~~~",
            "| A    |    B |\n| ---- | ---: |\n| 1    |    2 |",
        ];

        for snippet in cases {
            let md = format!("before\n\n{snippet}\n\nafter\n");
            let orig_blocks = parse_markdown(&md);
            assert_eq!(orig_blocks.len(), 3, "snippet={snippet}");

            // Delete middle block and save.
            let deleted = vec![orig_blocks[0].clone(), orig_blocks[2].clone()];
            let saved_deleted = patch_markdown(&md, &deleted);
            assert!(
                !saved_deleted.contains(snippet),
                "Expected snippet removed after delete: {snippet}"
            );

            // Undo restores exact cloned Block (including source_md) and saves again.
            let restored = vec![
                orig_blocks[0].clone(),
                orig_blocks[1].clone(),
                orig_blocks[2].clone(),
            ];
            let saved_restored = patch_markdown(&saved_deleted, &restored);
            assert_eq!(
                saved_restored, md,
                "Undo after delete+save must preserve exact bytes for: {snippet}"
            );
        }

        // Single-block note (disk becomes empty string between delete and Undo).
        let single_md = "![[p.png]]\n";
        let single_blocks = parse_markdown(single_md);
        let saved_empty = patch_markdown(single_md, &[]);
        assert_eq!(saved_empty, "");
        assert_eq!(patch_markdown(&saved_empty, &single_blocks), single_md);
    }

    #[test]
    fn editing_block_with_source_md_never_writes_stale_source_md() {
        let md = "![[p.png|old]]\n\n* old bullet\n\n~~~ js\nlet x = 1;\n~~~\n\n| A    | B |\n| ---- | --- |\n| 1    | 2 |\n\n***\n";
        let mut blocks = parse_markdown(md);
        if let Block::Image { alt, .. } = &mut blocks[0] {
            *alt = "new caption".into();
        }
        if let Block::BulletList { content, .. } = &mut blocks[1] {
            *content = "new bullet".into();
        }
        if let Block::Code { content, .. } = &mut blocks[2] {
            *content = "let x = 2;".into();
        }
        if let Block::Table { rows, .. } = &mut blocks[3] {
            rows[1][0] = "99".into();
        }
        if let Block::Divider { color, .. } = &mut blocks[4] {
            *color = Some("red".into());
        }

        // Even when patched from empty disk so every block goes through serialize_single_block:
        let out = patch_markdown("", &blocks);
        assert!(out.contains("new caption"));
        assert!(!out.contains("old"));
        assert!(out.contains("new bullet"));
        assert!(!out.contains("old bullet"));
        assert!(out.contains("let x = 2;"));
        assert!(!out.contains("let x = 1;"));
        assert!(out.contains("99"));
        assert!(out.contains("color=red"));
    }

    #[test]
    fn untouched_blocks_remain_byte_for_byte_identical_with_source_md() {
        let md = "![[p.png|300]]\r\n\r\n***\r\n\r\n* alpha\r\n+ beta\r\n\r\nunchanged tail";
        let mut blocks = parse_markdown(md);
        if let Block::BulletList { content, .. } = &mut blocks[2] {
            *content = "alpha edited".into();
        }
        let out = patch_markdown(md, &blocks);
        assert_eq!(
            out,
            "![[p.png|300]]\r\n\r\n***\r\n\r\n- alpha edited\r\n+ beta\r\n\r\nunchanged tail"
        );
    }
}
