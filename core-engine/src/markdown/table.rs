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

pub(super) fn find_closing_backticks(bytes: &[u8], start: usize, tick_len: usize) -> Option<usize> {
    let mut search = start;
    while search < bytes.len() {
        if bytes[search] == b'`' {
            let c_start = search;
            while search < bytes.len() && bytes[search] == b'`' {
                search += 1;
            }
            if search - c_start == tick_len {
                return Some(search);
            }
        } else {
            search += 1;
        }
    }
    None
}

fn contains_unescaped_pipe(s: &str) -> bool {
    let bytes = s.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'\\' && i + 1 < bytes.len() {
            i += 2;
            continue;
        }
        if bytes[i] == b'`' {
            let tick_start = i;
            while i < bytes.len() && bytes[i] == b'`' {
                i += 1;
            }
            if let Some(close_end) = find_closing_backticks(bytes, i, i - tick_start) {
                i = close_end;
            }
            continue;
        }
        if i + 1 < bytes.len() && bytes[i] == b'[' && bytes[i + 1] == b'[' {
            if let Some(rel_end) = s[i + 2..].find("]]") {
                i += 2 + rel_end + 2;
                continue;
            }
        }
        if bytes[i] == b'|' {
            return true;
        }
        i += 1;
    }
    false
}

fn replace_br_outside_code(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = String::with_capacity(s.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'`' {
            let tick_start = i;
            while i < bytes.len() && bytes[i] == b'`' {
                i += 1;
            }
            if let Some(close_end) = find_closing_backticks(bytes, i, i - tick_start) {
                out.push_str(&s[tick_start..close_end]);
                i = close_end;
            } else {
                out.push_str(&s[tick_start..i]);
            }
            continue;
        }
        if bytes[i] == b'<' {
            let rest = &s[i..];
            let rest_lower = rest.get(..6).map(|p| p.to_ascii_lowercase());
            if rest_lower
                .as_deref()
                .map(|p| p.starts_with("<br/>") || p.starts_with("<br />"))
                .unwrap_or(false)
            {
                let adv = if rest[..6].to_ascii_lowercase().starts_with("<br/>") {
                    5
                } else {
                    6
                };
                out.push('\n');
                i += adv;
                continue;
            }
            if rest
                .get(..4)
                .map(|p| p.eq_ignore_ascii_case("<br>"))
                .unwrap_or(false)
            {
                out.push('\n');
                i += 4;
                continue;
            }
        }
        if let Some(ch) = s[i..].chars().next() {
            out.push(ch);
            i += ch.len_utf8();
        } else {
            break;
        }
    }
    out
}

fn unescape_table_cell(raw: &str) -> String {
    let trimmed = raw.trim();
    let mut unescaped = String::with_capacity(trimmed.len());
    let bytes = trimmed.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'\\' && i + 1 < bytes.len() && bytes[i + 1] == b'|' {
            unescaped.push('|');
            i += 2;
            continue;
        }
        if let Some(ch) = trimmed[i..].chars().next() {
            unescaped.push(ch);
            i += ch.len_utf8();
        } else {
            break;
        }
    }
    replace_br_outside_code(&unescaped)
}

pub(super) fn split_table_row(line: &str) -> Option<Vec<String>> {
    let trimmed = line.trim();
    if trimmed.is_empty() || !contains_unescaped_pipe(trimmed) {
        return None;
    }

    let mut inner = trimmed.strip_prefix('|').unwrap_or(trimmed);
    if inner.ends_with('|') {
        let before = &inner[..inner.len() - 1];
        let backslashes = before.bytes().rev().take_while(|&b| b == b'\\').count();
        if backslashes % 2 == 0 {
            inner = before;
        }
    }

    let mut cells = Vec::new();
    let bytes = inner.as_bytes();
    let mut start = 0usize;
    let mut i = 0usize;

    while i < bytes.len() {
        if bytes[i] == b'\\' && i + 1 < bytes.len() {
            i += 2;
            continue;
        }
        if bytes[i] == b'`' {
            let tick_start = i;
            while i < bytes.len() && bytes[i] == b'`' {
                i += 1;
            }
            if let Some(close_end) = find_closing_backticks(bytes, i, i - tick_start) {
                i = close_end;
            }
            continue;
        }
        if i + 1 < bytes.len() && bytes[i] == b'[' && bytes[i + 1] == b'[' {
            if let Some(rel_end) = inner[i + 2..].find("]]") {
                i += 2 + rel_end + 2;
                continue;
            }
        }
        if bytes[i] == b'|' {
            cells.push(unescape_table_cell(&inner[start..i]));
            start = i + 1;
        }
        i += 1;
    }
    cells.push(unescape_table_cell(&inner[start..]));

    if cells.is_empty() {
        None
    } else {
        Some(cells)
    }
}

pub(super) fn parse_table_delimiter_row(line: &str) -> Option<Vec<String>> {
    let trimmed = line.trim();
    if trimmed.is_empty() || !trimmed.contains('|') {
        return None;
    }
    let mut inner = trimmed.strip_prefix('|').unwrap_or(trimmed);
    inner = inner.strip_suffix('|').unwrap_or(inner);
    if inner.trim().is_empty() {
        return None;
    }

    let mut alignments = Vec::new();
    for part in inner.split('|') {
        let cell = part.trim();
        if cell.is_empty() {
            return None;
        }
        let left_colon = cell.starts_with(':');
        let right_colon = cell.ends_with(':');
        let dashes = cell
            .strip_prefix(':')
            .unwrap_or(cell)
            .strip_suffix(':')
            .unwrap_or_else(|| cell.strip_prefix(':').unwrap_or(cell));
        if dashes.is_empty() || !dashes.bytes().all(|b| b == b'-') {
            return None;
        }
        let align = match (left_colon, right_colon) {
            (true, true) => "center",
            (true, false) => "left",
            (false, true) => "right",
            (false, false) => "",
        };
        alignments.push(align.to_string());
    }

    if alignments.is_empty() {
        None
    } else {
        Some(alignments)
    }
}

pub(super) fn escape_table_cell(cell: &str) -> String {
    let normalized = cell.replace("\r\n", "\n").replace('\r', "\n");
    let single_line = normalized.replace('\n', "<br>");
    let bytes = single_line.as_bytes();
    let mut out = String::with_capacity(single_line.len());
    let mut i = 0usize;

    while i < bytes.len() {
        if i + 1 < bytes.len() && bytes[i] == b'[' && bytes[i + 1] == b'[' {
            if let Some(rel_end) = single_line[i + 2..].find("]]") {
                let end = i + 2 + rel_end + 2;
                out.push_str(&single_line[i..end]);
                i = end;
                continue;
            }
        }
        if bytes[i] == b'|' {
            out.push_str("\\|");
            i += 1;
            continue;
        }
        if let Some(ch) = single_line[i..].chars().next() {
            out.push(ch);
            i += ch.len_utf8();
        } else {
            break;
        }
    }
    out
}
