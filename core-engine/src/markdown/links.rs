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

use super::parser::{has_image_extension, is_fence_close, parse_fence_open};
use super::table::find_closing_backticks;
use super::types::{BasenameMatch, ExtractedLink, RewriteResult};
use std::collections::HashMap;

/// Iterates over non-code-block lines and non-inline-code segments of a markdown string.
fn process_non_code_segments<F>(markdown: &str, mut on_segment: F) -> String
where
    F: FnMut(&str) -> String,
{
    let normalized = markdown.replace("\r\n", "\n").replace('\r', "\n");
    let had_trailing_nl = normalized.ends_with('\n');
    let lines: Vec<&str> = normalized.split('\n').collect();
    let mut out_lines: Vec<String> = Vec::with_capacity(lines.len());
    let mut active_fence: Option<(char, usize)> = None;

    for (idx, line) in lines.iter().enumerate() {
        // Avoid duplicating trailing empty line from split('\n')
        if had_trailing_nl && idx == lines.len() - 1 && line.is_empty() {
            continue;
        }

        if let Some((f_ch, f_len)) = active_fence {
            out_lines.push((*line).to_string());
            if is_fence_close(line, f_ch, f_len) {
                active_fence = None;
            }
            continue;
        }

        if let Some(fence) = parse_fence_open(line) {
            active_fence = Some((fence.ch, fence.len));
            out_lines.push((*line).to_string());
            continue;
        }

        // Split line by inline backtick spans so inline code stays untouched.
        let mut line_out = String::with_capacity(line.len());
        let bytes = line.as_bytes();
        let mut pos = 0usize;
        let mut text_start = 0usize;

        while pos < bytes.len() {
            if bytes[pos] == b'`' {
                let tick_start = pos;
                while pos < bytes.len() && bytes[pos] == b'`' {
                    pos += 1;
                }
                let tick_len = pos - tick_start;
                if let Some(close_end) = find_closing_backticks(bytes, pos, tick_len) {
                    if tick_start > text_start {
                        line_out.push_str(&on_segment(&line[text_start..tick_start]));
                    }
                    line_out.push_str(&line[tick_start..close_end]);
                    pos = close_end;
                    text_start = pos;
                }
            } else {
                pos += 1;
            }
        }
        if text_start < line.len() {
            line_out.push_str(&on_segment(&line[text_start..]));
        }
        out_lines.push(line_out);
    }

    let mut result = out_lines.join("\n");
    if had_trailing_nl {
        result.push('\n');
    }
    result
}

/// Visits non-code-block lines and non-inline-code segments without allocating strings.
fn visit_non_code_segments<F>(markdown: &str, mut on_segment: F)
where
    F: FnMut(&str),
{
    let mut active_fence: Option<(char, usize)> = None;

    for line in markdown.lines() {
        if let Some((f_ch, f_len)) = active_fence {
            if is_fence_close(line, f_ch, f_len) {
                active_fence = None;
            }
            continue;
        }

        if let Some(fence) = parse_fence_open(line) {
            active_fence = Some((fence.ch, fence.len));
            continue;
        }

        let bytes = line.as_bytes();
        let mut pos = 0usize;
        let mut text_start = 0usize;

        while pos < bytes.len() {
            if bytes[pos] == b'`' {
                let tick_start = pos;
                while pos < bytes.len() && bytes[pos] == b'`' {
                    pos += 1;
                }
                let tick_len = pos - tick_start;
                if let Some(close_end) = find_closing_backticks(bytes, pos, tick_len) {
                    if tick_start > text_start {
                        on_segment(&line[text_start..tick_start]);
                    }
                    pos = close_end;
                    text_start = pos;
                }
            } else {
                pos += 1;
            }
        }
        if text_start < line.len() {
            on_segment(&line[text_start..]);
        }
    }
}

fn strip_dest_title(raw: &str) -> &str {
    let s = raw.trim();
    let Some(quote) = s.as_bytes().last().copied() else {
        return s;
    };
    if quote != b'"' && quote != b'\'' {
        return s;
    }
    let inner = &s[..s.len() - 1];
    let Some(open) = inner.rfind(char::from(quote)) else {
        return s;
    };
    if open == 0 {
        return s;
    }
    let prev = inner.as_bytes()[open - 1];
    if prev == b' ' || prev == b'\t' {
        inner[..open].trim()
    } else {
        s
    }
}

fn clean_md_destination(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let without_title = if trimmed.starts_with('<') {
        trimmed
    } else {
        strip_dest_title(trimmed)
    };
    let href = without_title
        .trim()
        .strip_prefix('<')
        .and_then(|s| s.strip_suffix('>'))
        .unwrap_or(without_title.trim())
        .trim();
    let href = href.strip_prefix("./").unwrap_or(href).trim();
    let href = href.split('#').next().unwrap_or(href).trim();
    let href = href.strip_prefix("./").unwrap_or(href).trim();
    if href.is_empty()
        || href.starts_with('#')
        || starts_with_ignore_ascii_case(href, "http://")
        || starts_with_ignore_ascii_case(href, "https://")
        || starts_with_ignore_ascii_case(href, "mailto:")
    {
        return None;
    }
    Some(href.to_string())
}

fn collect_reference_definitions(seg: &str, defs: &mut HashMap<String, String>) {
    let bytes = seg.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] != b'[' || (i > 0 && bytes[i - 1] == b'!') {
            i += 1;
            continue;
        }
        if i + 1 < bytes.len() && bytes[i + 1] == b'[' {
            i += 1;
            continue;
        }
        if let Some(close) = seg[i + 1..].find(']') {
            let label_end = i + 1 + close;
            if label_end + 1 < bytes.len() && bytes[label_end + 1] == b':' {
                let id = seg[i + 1..label_end].trim().to_ascii_lowercase();
                let rest = seg[label_end + 2..].trim_start();
                let dest_raw = if rest.starts_with('<') {
                    rest.find('>').map(|end| &rest[..=end]).unwrap_or(rest)
                } else if rest.ends_with('"') || rest.ends_with('\'') {
                    rest
                } else {
                    rest.split_whitespace().next().unwrap_or(rest)
                };
                if !id.is_empty() {
                    if let Some(dest) = clean_md_destination(dest_raw) {
                        defs.entry(id).or_insert(dest);
                    }
                }
                i = label_end + 2;
                continue;
            }
        }
        i += 1;
    }
}

fn extract_links_from_segment(
    seg: &str,
    defs: &HashMap<String, String>,
    out: &mut Vec<ExtractedLink>,
) {
    let mut i = 0usize;
    let bytes = seg.as_bytes();
    while i < bytes.len() {
        // Wikilink: [[target]] or [[target|label]] (skip image embeds ![[pic.png]])
        if i + 1 < bytes.len() && bytes[i] == b'[' && bytes[i + 1] == b'[' {
            let is_embed = i > 0 && bytes[i - 1] == b'!';
            if let Some(rel_end) = seg[i + 2..].find("]]") {
                let inner = &seg[i + 2..i + 2 + rel_end];
                if !inner.contains('\n') && !inner.trim().is_empty() {
                    let (target_part, label_part) = match inner.split_once('|') {
                        Some((t, l)) => (t.trim(), Some(l.trim().to_string())),
                        None => (inner.trim(), None),
                    };
                    if !target_part.is_empty() && !(is_embed && has_image_extension(target_part)) {
                        out.push(ExtractedLink {
                            target: target_part.to_string(),
                            label: label_part,
                        });
                    }
                }
                i += 2 + rel_end + 2;
                continue;
            }
        }

        // Standard Markdown link: [label](target.md) (skip image ![...])
        if bytes[i] == b'[' && (i == 0 || bytes[i - 1] != b'!') {
            if let Some(close_bracket) = seg[i + 1..].find(']') {
                let label_end = i + 1 + close_bracket;
                let label = seg[i + 1..label_end].trim();
                if label_end + 1 < bytes.len() && bytes[label_end + 1] == b'(' {
                    if let Some(close_paren) = seg[label_end + 2..].find(')') {
                        let raw_href = seg[label_end + 2..label_end + 2 + close_paren].trim();
                        if let Some(href) = clean_md_destination(raw_href) {
                            out.push(ExtractedLink {
                                target: href,
                                label: if label.is_empty() {
                                    None
                                } else {
                                    Some(label.to_string())
                                },
                            });
                        }
                        i = label_end + 2 + close_paren + 1;
                        continue;
                    }
                } else if label_end + 1 < bytes.len() && bytes[label_end + 1] == b'[' {
                    if let Some(id_close) = seg[label_end + 2..].find(']') {
                        let id_raw = seg[label_end + 2..label_end + 2 + id_close].trim();
                        let id = if id_raw.is_empty() { label } else { id_raw };
                        if let Some(dest) = defs.get(&id.to_ascii_lowercase()) {
                            out.push(ExtractedLink {
                                target: dest.clone(),
                                label: if label.is_empty() {
                                    None
                                } else {
                                    Some(label.to_string())
                                },
                            });
                        }
                        i = label_end + 2 + id_close + 1;
                        continue;
                    }
                }
            }
        }

        i += 1;
    }
}

fn starts_with_ignore_ascii_case(s: &str, prefix: &str) -> bool {
    s.get(..prefix.len())
        .is_some_and(|head| head.eq_ignore_ascii_case(prefix))
}

fn extract_link_targets_from_segment(
    seg: &str,
    defs: &HashMap<String, String>,
    out: &mut Vec<String>,
) {
    let mut i = 0usize;
    let bytes = seg.as_bytes();
    while i < bytes.len() {
        // Wikilink: [[target]] or [[target|label]] (skip image embeds ![[pic.png]])
        if i + 1 < bytes.len() && bytes[i] == b'[' && bytes[i + 1] == b'[' {
            let is_embed = i > 0 && bytes[i - 1] == b'!';
            if let Some(rel_end) = seg[i + 2..].find("]]") {
                let inner = &seg[i + 2..i + 2 + rel_end];
                if !inner.contains('\n') && !inner.trim().is_empty() {
                    let target_part = match inner.split_once('|') {
                        Some((t, _)) => t.trim(),
                        None => inner.trim(),
                    };
                    if !target_part.is_empty() && !(is_embed && has_image_extension(target_part)) {
                        out.push(target_part.to_string());
                    }
                }
                i += 2 + rel_end + 2;
                continue;
            }
        }

        // Standard Markdown link: [label](target.md) (skip image ![...])
        if bytes[i] == b'[' && (i == 0 || bytes[i - 1] != b'!') {
            if let Some(close_bracket) = seg[i + 1..].find(']') {
                let label_end = i + 1 + close_bracket;
                let label = seg[i + 1..label_end].trim();
                if label_end + 1 < bytes.len() && bytes[label_end + 1] == b'(' {
                    if let Some(close_paren) = seg[label_end + 2..].find(')') {
                        let raw_href = seg[label_end + 2..label_end + 2 + close_paren].trim();
                        if let Some(href) = clean_md_destination(raw_href) {
                            out.push(href);
                        }
                        i = label_end + 2 + close_paren + 1;
                        continue;
                    }
                } else if label_end + 1 < bytes.len() && bytes[label_end + 1] == b'[' {
                    if let Some(id_close) = seg[label_end + 2..].find(']') {
                        let id_raw = seg[label_end + 2..label_end + 2 + id_close].trim();
                        let id = if id_raw.is_empty() { label } else { id_raw };
                        if let Some(dest) = defs.get(&id.to_ascii_lowercase()) {
                            out.push(dest.clone());
                        }
                        i = label_end + 2 + id_close + 1;
                        continue;
                    }
                }
            }
        }

        i += 1;
    }
}

/// Extracts all `[[wikilinks]]` and local `[md](links)` outside of code blocks and inline code.
fn reference_definitions(markdown: &str) -> HashMap<String, String> {
    let mut defs = HashMap::new();
    visit_non_code_segments(markdown, |seg| {
        collect_reference_definitions(seg, &mut defs);
    });
    defs
}

pub fn extract_links(markdown: &str) -> Vec<ExtractedLink> {
    let defs = reference_definitions(markdown);
    let mut links = Vec::new();
    visit_non_code_segments(markdown, |seg| {
        extract_links_from_segment(seg, &defs, &mut links);
    });
    links
}

/// Extracts link targets without allocating display labels (for cold vault indexing).
pub fn extract_link_targets(markdown: &str) -> Vec<String> {
    let defs = reference_definitions(markdown);
    let mut targets = Vec::new();
    visit_non_code_segments(markdown, |seg| {
        extract_link_targets_from_segment(seg, &defs, &mut targets);
    });
    targets
}

fn normalize_link_cmp(s: &str) -> String {
    let no_anchor = s.split('#').next().unwrap_or(s).trim();
    let slashed = no_anchor.replace('\\', "/");
    let stripped = slashed.strip_prefix("./").unwrap_or(&slashed);
    stripped
        .strip_suffix(".md")
        .or_else(|| stripped.strip_suffix(".MD"))
        .unwrap_or(stripped)
        .to_ascii_lowercase()
}

/// Rewrites `[[old_target]]` (and unique `[[old_basename]]`) wikilinks to `[[new_target]]`
/// outside code blocks and inline code spans.
pub fn rewrite_wikilinks(
    markdown: &str,
    old_target: &str,
    old_basename: &str,
    new_target: &str,
    basename_match: BasenameMatch,
) -> RewriteResult {
    let old_norm = normalize_link_cmp(old_target);
    let base_norm = normalize_link_cmp(old_basename);
    let allow_basename = basename_match == BasenameMatch::UniqueOnly;
    let mut changed = false;

    let updated = process_non_code_segments(markdown, |seg| {
        let mut out = String::with_capacity(seg.len());
        let bytes = seg.as_bytes();
        let mut i = 0usize;
        while i < bytes.len() {
            if i + 1 < bytes.len() && bytes[i] == b'[' && bytes[i + 1] == b'[' {
                if let Some(rel_end) = seg[i + 2..].find("]]") {
                    let inner = &seg[i + 2..i + 2 + rel_end];
                    if !inner.contains('\n') {
                        let (target_part, label_suffix) = match inner.split_once('|') {
                            Some((t, l)) => (t.trim(), Some(l)),
                            None => (inner.trim(), None),
                        };
                        let (path_part, anchor_part) = match target_part.split_once('#') {
                            Some((p, a)) => (p.trim(), Some(a)),
                            None => (target_part, None),
                        };
                        let cmp = normalize_link_cmp(path_part);
                        let matches = cmp == old_norm
                            || (allow_basename && !cmp.contains('/') && cmp == base_norm);
                        if matches {
                            changed = true;
                            out.push_str("[[");
                            out.push_str(new_target);
                            if let Some(anchor) = anchor_part {
                                out.push('#');
                                out.push_str(anchor);
                            }
                            if let Some(label) = label_suffix {
                                out.push('|');
                                out.push_str(label);
                            }
                            out.push_str("]]");
                            i += 2 + rel_end + 2;
                            continue;
                        }
                    }
                    out.push_str(&seg[i..i + 2 + rel_end + 2]);
                    i += 2 + rel_end + 2;
                    continue;
                }
            }
            if let Some(ch) = seg[i..].chars().next() {
                out.push(ch);
                i += ch.len_utf8();
            } else {
                break;
            }
        }
        out
    });

    RewriteResult {
        markdown: updated,
        changed,
    }
}

/// Extracts a concise single-line snippet around the first line mentioning `target_needle`.
pub fn extract_snippet(markdown: &str, target_needle: &str) -> String {
    let needle_lower = normalize_link_cmp(target_needle);
    let base_needle = needle_lower
        .rsplit('/')
        .next()
        .unwrap_or(&needle_lower)
        .to_string();

    let mut chosen: Option<String> = None;
    let mut active_fence: Option<(char, usize)> = None;

    for raw_line in markdown.lines() {
        if let Some((f_ch, f_len)) = active_fence {
            if is_fence_close(raw_line, f_ch, f_len) {
                active_fence = None;
            }
            continue;
        }
        if let Some(fence) = parse_fence_open(raw_line) {
            active_fence = Some((fence.ch, fence.len));
            continue;
        }

        let trimmed = raw_line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let lower = trimmed.to_ascii_lowercase();
        if (!needle_lower.is_empty() && lower.contains(&needle_lower))
            || (!base_needle.is_empty() && lower.contains(&base_needle))
        {
            chosen = Some(trimmed.to_string());
            break;
        }
    }

    let raw = chosen.unwrap_or_default();
    let cleaned = raw.trim_start_matches('#').trim();
    const MAX_CHARS: usize = 120;
    if cleaned.chars().count() <= MAX_CHARS {
        cleaned.to_string()
    } else {
        let truncated: String = cleaned.chars().take(MAX_CHARS - 1).collect();
        format!("{truncated}…")
    }
}
