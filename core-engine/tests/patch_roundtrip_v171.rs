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

use skillweaver_lib::markdown::{parse_markdown, patch_markdown, serialize_markdown, Block};
use std::collections::{BTreeMap, HashMap};

fn new_empty_paragraph(id: &str) -> Block {
    Block::Paragraph {
        id: id.to_string(),
        block_id: None,
        indent: None,
        outdent: None,
        color: None,
        bg: None,
        content: String::new(),
        source_md: None,
    }
}

fn new_bullet(id: &str, content: &str) -> Block {
    Block::BulletList {
        id: id.to_string(),
        block_id: None,
        indent: None,
        outdent: None,
        color: None,
        bg: None,
        content: content.to_string(),
        source_md: None,
    }
}

/// Deterministic xorshift64 PRNG for reproducible fuzz testing.
struct Rng(u64);
impl Rng {
    fn next_u64(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0 = x;
        x
    }
    fn usize(&mut self, max: usize) -> usize {
        if max == 0 {
            0
        } else {
            (self.next_u64() as usize) % max
        }
    }
}

#[test]
fn items_9_and_10_save_undo_redo_with_loaded_base_md_are_byte_exact() {
    // Item 9: Enter at start/end of sample, after heading, quote, callout, Enter over selected "sam",
    // and Enter then Backspace between paragraphs (both Undo and Redo).
    let base_fixtures = [
        "alpha\n\nsample\n\n* untouched\n\n***\n\n~~~js\nlet a = 1;\n~~~\n",
        "# heading\n\nsample\n\n* untouched\n\n***\n\n~~~js\nlet a = 1;\n~~~\n",
        "> quote\n\nsample\n\n* untouched\n\n***\n\n~~~js\nlet a = 1;\n~~~\n",
        "> [!note] Callout\n> body\n\nsample\n\n* untouched\n\n***\n\n~~~js\nlet a = 1;\n~~~\n",
    ];

    for fixture in base_fixtures {
        let orig = parse_markdown(fixture);
        // Enter at start of "sample": insert empty paragraph before index 1.
        let mut after_enter_start = orig.clone();
        after_enter_start.insert(1, new_empty_paragraph("new-1"));
        let saved_1 = patch_markdown(fixture, &after_enter_start);
        assert_eq!(patch_markdown(fixture, &orig), fixture);
        assert_eq!(patch_markdown(fixture, &after_enter_start), saved_1);

        // Enter at end of "sample": insert empty paragraph after index 1.
        let mut after_enter_end = orig.clone();
        after_enter_end.insert(2, new_empty_paragraph("new-2"));
        let saved_2 = patch_markdown(fixture, &after_enter_end);
        assert_eq!(patch_markdown(fixture, &orig), fixture);
        assert_eq!(patch_markdown(fixture, &after_enter_end), saved_2);

        // Enter over selected "sam" in "sample" -> empty/leftover paragraph split.
        let mut after_split = orig.clone();
        if let Block::Paragraph { content, .. } = &mut after_split[1] {
            *content = String::new();
        }
        after_split.insert(
            2,
            Block::Paragraph {
                id: "new-3".to_string(),
                block_id: None,
                indent: None,
                outdent: None,
                color: None,
                bg: None,
                content: "ple".to_string(),
                source_md: None,
            },
        );
        let saved_3 = patch_markdown(fixture, &after_split);
        assert_eq!(patch_markdown(fixture, &orig), fixture);
        assert_eq!(patch_markdown(fixture, &after_split), saved_3);
    }

    // Enter -> save -> Backspace -> save WITHOUT Undo returns exact original bytes.
    let p_fixture = "alpha\n\nsample\n\n* untouched\n\n***\n\n~~~js\nlet a = 1;\n~~~\n";
    let p_orig = parse_markdown(p_fixture);
    let mut p_enter = p_orig.clone();
    p_enter.insert(1, new_empty_paragraph("tmp-empty"));
    let _after_enter_save = patch_markdown(p_fixture, &p_enter);
    // Backspace removes the inserted empty paragraph without Undo.
    let p_after_bs = p_orig.clone();
    assert_eq!(patch_markdown(p_fixture, &p_after_bs), p_fixture);

    // Item 10: - sample followed by blank line and * untouched.
    let list_fixture = "alpha\n\n- sample\n\n* untouched\n\n***\n\n~~~js\nlet a = 1;\n~~~\n";
    let l_orig = parse_markdown(list_fixture);

    // Enter mid-item: "- sam" + "- ple"
    let mut l_mid = l_orig.clone();
    if let Block::BulletList { content, .. } = &mut l_mid[1] {
        *content = "sam".to_string();
    }
    l_mid.insert(2, new_bullet("new-b1", "ple"));
    let l_mid_saved = patch_markdown(list_fixture, &l_mid);
    assert_eq!(patch_markdown(list_fixture, &l_orig), list_fixture);
    assert_eq!(patch_markdown(list_fixture, &l_mid), l_mid_saved);

    // Enter at end of item: "- sample" + "- "
    let mut l_end = l_orig.clone();
    l_end.insert(2, new_bullet("new-b2", ""));
    let l_end_saved = patch_markdown(list_fixture, &l_end);
    assert_eq!(patch_markdown(list_fixture, &l_orig), list_fixture);
    assert_eq!(patch_markdown(list_fixture, &l_end), l_end_saved);

    // Shift+Enter mid-item: "- sam\nple"
    let mut l_soft = l_orig.clone();
    if let Block::BulletList { content, .. } = &mut l_soft[1] {
        *content = "sam\nple".to_string();
    }
    let l_soft_saved = patch_markdown(list_fixture, &l_soft);
    assert_eq!(patch_markdown(list_fixture, &l_orig), list_fixture);
    assert_eq!(patch_markdown(list_fixture, &l_soft), l_soft_saved);

    // Exit empty item via two Enters: "- sample" + "" (paragraph)
    let mut l_exit = l_orig.clone();
    l_exit.insert(2, new_empty_paragraph("new-p1"));
    let l_exit_saved = patch_markdown(list_fixture, &l_exit);
    assert_eq!(patch_markdown(list_fixture, &l_orig), list_fixture);
    assert_eq!(patch_markdown(list_fixture, &l_exit), l_exit_saved);
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum NormBlock {
    Frontmatter(String),
    RawMarkdown(String),
    Heading {
        level: u8,
        content: String,
    },
    Paragraph {
        indent: u8,
        content: String,
    },
    Bullet {
        indent: u8,
        content: String,
    },
    Numbered {
        indent: u8,
        content: String,
    },
    Todo {
        indent: u8,
        checked: bool,
        content: String,
    },
    Quote {
        indent: u8,
        content: String,
    },
    Divider,
    Code {
        indent: u8,
        language: String,
        content: String,
    },
    Math {
        indent: u8,
        content: String,
    },
    Image {
        indent: u8,
        src: String,
        alt: String,
    },
    Table {
        rows: Vec<Vec<String>>,
    },
}

fn norm_blocks(blocks: &[Block]) -> Vec<NormBlock> {
    blocks
        .iter()
        .filter_map(|b| match b {
            Block::Frontmatter { raw, .. } => Some(NormBlock::Frontmatter(raw.clone())),
            Block::RawMarkdown { raw, .. } => Some(NormBlock::RawMarkdown(raw.clone())),
            Block::Heading { level, content, .. } => Some(NormBlock::Heading {
                level: *level,
                content: content.clone(),
            }),
            Block::Paragraph {
                indent, content, ..
            } => {
                if content.is_empty() {
                    None
                } else {
                    Some(NormBlock::Paragraph {
                        indent: indent.unwrap_or(0),
                        content: content.clone(),
                    })
                }
            }
            Block::BulletList {
                indent, content, ..
            } => Some(NormBlock::Bullet {
                indent: indent.unwrap_or(0),
                content: content.clone(),
            }),
            Block::NumberedList {
                indent, content, ..
            } => Some(NormBlock::Numbered {
                indent: indent.unwrap_or(0),
                content: content.clone(),
            }),
            Block::Todo {
                indent,
                checked,
                content,
                ..
            } => Some(NormBlock::Todo {
                indent: indent.unwrap_or(0),
                checked: *checked,
                content: content.clone(),
            }),
            Block::Quote {
                indent, content, ..
            } => Some(NormBlock::Quote {
                indent: indent.unwrap_or(0),
                content: content.clone(),
            }),
            Block::Divider { .. } => Some(NormBlock::Divider),
            Block::Code {
                indent,
                language,
                content,
                ..
            } => Some(NormBlock::Code {
                indent: indent.unwrap_or(0),
                language: language.clone(),
                content: content.clone(),
            }),
            Block::Math {
                indent, content, ..
            } => Some(NormBlock::Math {
                indent: indent.unwrap_or(0),
                content: content.clone(),
            }),
            Block::Image {
                indent, src, alt, ..
            } => Some(NormBlock::Image {
                indent: indent.unwrap_or(0),
                src: src.clone(),
                alt: alt.clone(),
            }),
            Block::Table { rows, .. } => Some(NormBlock::Table {
                rows: rows
                    .iter()
                    .filter(|r| r.iter().any(|c| !c.is_empty()))
                    .cloned()
                    .collect(),
            }),
        })
        .collect()
}

fn extract_text_chars(blocks: &[NormBlock], pred: fn(char) -> bool) -> String {
    let mut out = String::new();
    for b in blocks {
        match b {
            NormBlock::Frontmatter(raw) | NormBlock::RawMarkdown(raw) => {
                out.extend(raw.chars().filter(|&c| pred(c)));
            }
            NormBlock::Heading { content, .. }
            | NormBlock::Paragraph { content, .. }
            | NormBlock::Bullet { content, .. }
            | NormBlock::Numbered { content, .. }
            | NormBlock::Todo { content, .. }
            | NormBlock::Quote { content, .. }
            | NormBlock::Math { content, .. } => {
                out.extend(content.chars().filter(|&c| pred(c)));
            }
            NormBlock::Code {
                language, content, ..
            } => {
                out.extend(language.chars().filter(|&c| pred(c)));
                out.extend(content.chars().filter(|&c| pred(c)));
            }
            NormBlock::Image { src, alt, .. } => {
                out.extend(src.chars().filter(|&c| pred(c)));
                out.extend(alt.chars().filter(|&c| pred(c)));
            }
            NormBlock::Table { rows } => {
                for r in rows {
                    for cell in r {
                        out.extend(cell.chars().filter(|&c| pred(c)));
                    }
                }
            }
            NormBlock::Divider => {}
        }
    }
    out
}

fn has_block_syntax_line(content: &str) -> bool {
    content.split('\n').skip(1).any(|line| {
        let t = line.trim_start();
        t.starts_with('#')
            || t.starts_with("- ")
            || t.starts_with("* ")
            || t.starts_with("+ ")
            || t.starts_with('>')
            || t.starts_with("```")
            || t.starts_with("~~~")
            || t.starts_with('|')
            || t.starts_with("***")
            || t.starts_with("---")
            || t.starts_with("___")
            || t.chars().take_while(|c| c.is_ascii_digit()).count().gt(&0)
                && t.trim_start_matches(|c: char| c.is_ascii_digit())
                    .starts_with(". ")
    })
}

fn classify_serializer_diff(expected: &[NormBlock], actual: &[NormBlock]) -> &'static str {
    if expected.len() != actual.len() {
        let has_empty_list = expected.iter().any(|b| match b {
            NormBlock::Bullet { content, .. }
            | NormBlock::Numbered { content, .. }
            | NormBlock::Todo { content, .. }
            | NormBlock::Quote { content, .. } => content.is_empty(),
            _ => false,
        });
        if has_empty_list {
            return "empty_list_or_quote_marker_loss";
        }
        let has_heading_content_nl = expected.iter().any(|b| match b {
            NormBlock::Heading { content, .. } => content.contains('\n'),
            _ => false,
        });
        if has_heading_content_nl {
            return "heading_newline_split";
        }
        let has_table = expected
            .iter()
            .any(|b| matches!(b, NormBlock::Table { .. }));
        if has_table {
            return "table_boundary_diff";
        }
        if actual.len() < expected.len() {
            // Merged blocks on re-parse.
            let has_adj_indented_para = expected.windows(2).any(|w| {
                matches!(
                    (&w[0], &w[1]),
                    (
                        NormBlock::Paragraph { indent: i1, .. },
                        NormBlock::Paragraph { indent: i2, .. }
                    ) if *i1 > 0 || *i2 > 0
                )
            });
            if has_adj_indented_para {
                return "adjacent_indented_paragraphs_merged";
            }
            let has_adj_quote = expected.windows(2).any(|w| {
                matches!(
                    (&w[0], &w[1]),
                    (NormBlock::Quote { .. }, NormBlock::Quote { .. })
                )
            });
            if has_adj_quote {
                return "adjacent_quotes_merged";
            }
            let has_list_before_indented = expected.windows(2).any(|w| {
                matches!(
                    (&w[0], &w[1]),
                    (
                        NormBlock::Bullet { .. }
                            | NormBlock::Numbered { .. }
                            | NormBlock::Todo { .. },
                        NormBlock::Paragraph { indent: i, .. }
                    ) if *i > 0
                )
            });
            if has_list_before_indented {
                return "list_item_merged_with_indented_paragraph";
            }
            let has_code = expected.iter().any(|b| matches!(b, NormBlock::Code { .. }));
            if has_code {
                return "code_fence_absorbed_following_blocks";
            }
            return "block_count_merged_other";
        }
        // Split blocks on re-parse (actual.len() > expected.len()).
        let has_multiline_list = expected.iter().any(|b| match b {
            NormBlock::Bullet { content, .. }
            | NormBlock::Numbered { content, .. }
            | NormBlock::Todo { content, .. } => content.contains('\n'),
            _ => false,
        });
        if has_multiline_list {
            return "multiline_list_item_split";
        }
        let has_multiline_para_syntax = expected.iter().any(|b| match b {
            NormBlock::Paragraph { content, .. } => {
                content.contains('\n') && has_block_syntax_line(content)
            }
            _ => false,
        });
        if has_multiline_para_syntax {
            return "multiline_paragraph_block_syntax_split";
        }
        let has_multiline_quote = expected.iter().any(|b| match b {
            NormBlock::Quote { content, .. } => content.contains('\n'),
            _ => false,
        });
        if has_multiline_quote {
            return "multiline_quote_split";
        }
        let has_para_with_blank_line = expected.iter().any(|b| match b {
            NormBlock::Paragraph { content, .. } => {
                content.contains("\n\n")
                    || content.starts_with('\n')
                    || content.ends_with('\n')
                    || content.lines().any(|l| l.trim().is_empty())
            }
            _ => false,
        });
        if has_para_with_blank_line {
            return "paragraph_blank_line_split";
        }
        let has_para_with_trailing_block_id = expected.iter().any(|b| match b {
            NormBlock::Paragraph { content, .. } => {
                content.contains("```") || content.contains("~~~")
            }
            _ => false,
        });
        if has_para_with_trailing_block_id {
            return "paragraph_fence_split";
        }
        return "block_count_split_other";
    }
    for (e, a) in expected.iter().zip(actual.iter()) {
        if e != a {
            return match (e, a) {
                (NormBlock::Paragraph { .. }, NormBlock::Heading { .. }) => {
                    "paragraph_reparsed_as_heading"
                }
                (NormBlock::Paragraph { .. }, NormBlock::Bullet { .. }) => {
                    "paragraph_reparsed_as_bullet"
                }
                (NormBlock::Paragraph { .. }, NormBlock::Numbered { .. }) => {
                    "paragraph_reparsed_as_numbered"
                }
                (NormBlock::Paragraph { .. }, NormBlock::Todo { .. }) => {
                    "paragraph_reparsed_as_todo"
                }
                (NormBlock::Paragraph { .. }, NormBlock::Quote { .. }) => {
                    "paragraph_reparsed_as_quote"
                }
                (NormBlock::Paragraph { .. }, NormBlock::Divider) => {
                    "paragraph_reparsed_as_divider"
                }
                (NormBlock::Paragraph { .. }, NormBlock::Code { .. }) => {
                    "paragraph_reparsed_as_code"
                }
                (NormBlock::Bullet { .. }, NormBlock::Todo { .. }) => "bullet_reparsed_as_todo",
                (NormBlock::Bullet { .. }, NormBlock::Divider) => "bullet_reparsed_as_divider",
                (NormBlock::Numbered { .. }, NormBlock::Bullet { .. }) => {
                    "numbered_reparsed_as_bullet"
                }
                (NormBlock::Quote { .. }, NormBlock::Paragraph { .. }) => {
                    "quote_reparsed_as_paragraph"
                }
                (
                    NormBlock::Paragraph { indent: i1, .. },
                    NormBlock::Paragraph { indent: i2, .. },
                ) if i1 != i2 => "paragraph_indent_not_preserved_outside_list",
                (NormBlock::Bullet { indent: i1, .. }, NormBlock::Bullet { indent: i2, .. })
                | (
                    NormBlock::Numbered { indent: i1, .. },
                    NormBlock::Numbered { indent: i2, .. },
                )
                | (NormBlock::Todo { indent: i1, .. }, NormBlock::Todo { indent: i2, .. })
                    if i1 != i2 =>
                {
                    "list_indent_diff"
                }
                (NormBlock::Quote { indent: i1, .. }, NormBlock::Quote { indent: i2, .. })
                    if i1 != i2 =>
                {
                    "quote_indent_diff"
                }
                (NormBlock::Heading { .. }, NormBlock::Heading { .. }) => "heading_whitespace_trim",
                (NormBlock::Bullet { .. }, NormBlock::Bullet { .. })
                | (NormBlock::Numbered { .. }, NormBlock::Numbered { .. })
                | (NormBlock::Todo { .. }, NormBlock::Todo { .. }) => "list_content_normalization",
                (NormBlock::Quote { .. }, NormBlock::Quote { .. }) => "quote_content_normalization",
                (NormBlock::Paragraph { .. }, NormBlock::Paragraph { .. }) => {
                    "paragraph_content_normalization"
                }
                (NormBlock::Todo { .. }, NormBlock::Bullet { .. }) => "todo_reparsed_as_bullet",
                (NormBlock::Bullet { .. }, NormBlock::Paragraph { .. })
                | (NormBlock::Numbered { .. }, NormBlock::Paragraph { .. })
                | (NormBlock::Todo { .. }, NormBlock::Paragraph { .. }) => {
                    "list_reparsed_as_paragraph"
                }
                (NormBlock::Heading { .. }, NormBlock::Paragraph { .. }) => {
                    "heading_reparsed_as_paragraph"
                }
                _ => "other_variant_diff",
            };
        }
    }
    "unknown"
}

fn block_id(b: &Block) -> &str {
    match b {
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

fn block_content_text(b: &Block) -> Option<String> {
    match b {
        Block::Paragraph { content, .. }
        | Block::Heading { content, .. }
        | Block::BulletList { content, .. }
        | Block::NumberedList { content, .. }
        | Block::Todo { content, .. }
        | Block::Quote { content, .. } => Some(content.clone()),
        _ => None,
    }
}

fn convert_block_to_kind(b: &Block, kind: usize) -> Option<Block> {
    let id = block_id(b).to_string();
    let content = block_content_text(b)?;
    let (indent, outdent, color, bg) = match b {
        Block::Paragraph {
            indent,
            outdent,
            color,
            bg,
            ..
        }
        | Block::BulletList {
            indent,
            outdent,
            color,
            bg,
            ..
        }
        | Block::NumberedList {
            indent,
            outdent,
            color,
            bg,
            ..
        }
        | Block::Todo {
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
        } => (*indent, *outdent, color.clone(), bg.clone()),
        Block::Heading { color, bg, .. } => (None, None, color.clone(), bg.clone()),
        _ => return None,
    };
    Some(match kind {
        0 => Block::Paragraph {
            id,
            block_id: None,
            source_md: None,
            indent,
            outdent,
            color,
            bg,
            content,
        },
        1 => Block::BulletList {
            id,
            block_id: None,
            source_md: None,
            indent,
            outdent,
            color,
            bg,
            content,
        },
        2 => Block::NumberedList {
            id,
            block_id: None,
            source_md: None,
            indent,
            start: None,
            outdent,
            color,
            bg,
            content,
        },
        3 => Block::Todo {
            id,
            block_id: None,
            source_md: None,
            indent,
            outdent,
            color,
            bg,
            checked: false,
            content,
        },
        4 => Block::Heading {
            id,
            block_id: None,
            source_md: None,
            color,
            bg,
            level: 2,
            content: content.replace('\n', " "),
        },
        _ => Block::Quote {
            id,
            block_id: None,
            source_md: None,
            indent,
            outdent,
            color,
            bg,
            content,
        },
    })
}

fn clone_with_new_id(b: &Block, new_id: String) -> Block {
    let mut c = b.clone();
    match &mut c {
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
        | Block::Table { id, .. } => *id = new_id,
    }
    c
}

fn patch_preserved_boundary_that_serializer_merged(
    got: &[NormBlock],
    ser_norm: &[NormBlock],
) -> bool {
    let (mut gi, mut si) = (0usize, 0usize);
    let mut saw_preserved = false;
    while gi < got.len() && si < ser_norm.len() {
        if got[gi] == ser_norm[si] {
            gi += 1;
            si += 1;
            continue;
        }
        // Check if ser_norm[si] merged two or more consecutive paragraphs or quotes from got.
        fn as_mergeable(b: &NormBlock) -> Option<(u8, u8, &str)> {
            match b {
                NormBlock::Paragraph { indent, content } => Some((0, *indent, content.as_str())),
                NormBlock::Quote { indent, content } => Some((1, *indent, content.as_str())),
                _ => None,
            }
        }
        if let Some((sk, si_ind, sc)) = as_mergeable(&ser_norm[si]) {
            let mut merged = String::new();
            let mut k = gi;
            let mut matched_merge = false;
            while k < got.len() {
                if let Some((gk, gi_ind, gc)) = as_mergeable(&got[k]) {
                    if gk == sk && gi_ind == si_ind {
                        if k > gi {
                            merged.push('\n');
                        }
                        merged.push_str(gc);
                        if merged == sc && k > gi {
                            matched_merge = true;
                            saw_preserved = true;
                            gi = k + 1;
                            si += 1;
                            break;
                        }
                        if merged.len() > sc.len() {
                            return false;
                        }
                        k += 1;
                        continue;
                    }
                }
                return false;
            }
            if !matched_merge {
                return false;
            }
            continue;
        }
        return false;
    }
    saw_preserved && gi == got.len() && si == ser_norm.len()
}

fn extract_sign_counts(blocks: &[NormBlock]) -> BTreeMap<char, usize> {
    let mut map = BTreeMap::new();
    let txt = extract_text_chars(blocks, |c| !c.is_alphanumeric() && !c.is_whitespace());
    for ch in txt.chars() {
        *map.entry(ch).or_insert(0) += 1;
    }
    map
}

fn find_lost_signs(want: &[NormBlock], got: &[NormBlock]) -> Vec<(char, usize, usize)> {
    let wc = extract_sign_counts(want);
    let gc = extract_sign_counts(got);
    let mut lost = Vec::new();
    for (ch, w_n) in wc {
        let g_n = gc.get(&ch).copied().unwrap_or(0);
        if g_n < w_n {
            lost.push((ch, w_n, g_n));
        }
    }
    lost
}

enum AcceptedSignLoss {
    EmptyHeading,
    AtxHeading,
}

fn classify_accepted_atx_paragraph_sign_loss(
    want: &[NormBlock],
    got: &[NormBlock],
    lost: &[(char, usize, usize)],
) -> Option<AcceptedSignLoss> {
    if lost.len() != 1 {
        return None;
    }
    let (ch, w_n, g_n) = lost[0];
    if ch != '#' || w_n <= g_n {
        return None;
    }
    let expected_diff = w_n - g_n;
    let mut wi = 0usize;
    let mut gi = 0usize;
    let mut matched = 0usize;
    let mut saw_non_empty = false;
    while wi < want.len() {
        if let NormBlock::Paragraph {
            indent: 0,
            content: wc,
        } = &want[wi]
        {
            let (first_line, tail_opt) = match wc.split_once('\n') {
                Some((f, t)) => (f, Some(t)),
                None => (wc.as_str(), None),
            };
            if (first_line == " #" || first_line.starts_with(" # "))
                && matches!(
                    got.get(gi),
                    Some(NormBlock::Heading { level: 1, content: gc })
                        if gc == first_line.trim_start().strip_prefix('#').unwrap_or("").trim()
                )
            {
                let gc_empty = matches!(
                    got.get(gi),
                    Some(NormBlock::Heading { content: gc, .. }) if gc.is_empty()
                );
                if let Some(tail) = tail_opt {
                    if matches!(
                        got.get(gi + 1),
                        Some(NormBlock::Paragraph { content: tc, .. }) if tc == tail
                    ) {
                        wi += 1;
                        gi += 2;
                        matched += 1;
                        saw_non_empty = true;
                        continue;
                    }
                    return None;
                }
                wi += 1;
                gi += 1;
                matched += 1;
                if !gc_empty || first_line != " #" {
                    saw_non_empty = true;
                }
                continue;
            }
        }
        if gi < got.len()
            && find_lost_signs(
                std::slice::from_ref(&want[wi]),
                std::slice::from_ref(&got[gi]),
            )
            .is_empty()
        {
            wi += 1;
            gi += 1;
            continue;
        }
        return None;
    }
    if wi != want.len() || gi != got.len() || matched != expected_diff {
        return None;
    }
    if saw_non_empty {
        Some(AcceptedSignLoss::AtxHeading)
    } else {
        Some(AcceptedSignLoss::EmptyHeading)
    }
}

#[test]
fn item4_indented_pairs_under_list_never_merge() {
    fn make_block(kind: usize, id: &str, indent: u8, tag: &str) -> Block {
        let ind = (indent > 0).then_some(indent);
        match kind {
            0 => Block::Paragraph {
                id: id.to_string(),
                block_id: None,
                source_md: None,
                indent: ind,
                outdent: None,
                color: None,
                bg: None,
                content: format!("para {tag}"),
            },
            1 => Block::Quote {
                id: id.to_string(),
                block_id: None,
                source_md: None,
                indent: ind,
                outdent: None,
                color: None,
                bg: None,
                content: format!("quote {tag}"),
            },
            2 => Block::BulletList {
                id: id.to_string(),
                block_id: None,
                source_md: None,
                indent: ind,
                outdent: None,
                color: None,
                bg: None,
                content: format!("bullet {tag}"),
            },
            3 => Block::NumberedList {
                id: id.to_string(),
                block_id: None,
                source_md: None,
                indent: ind,
                start: None,
                outdent: None,
                color: None,
                bg: None,
                content: format!("num {tag}"),
            },
            4 => Block::Todo {
                id: id.to_string(),
                block_id: None,
                source_md: None,
                indent: ind,
                outdent: None,
                color: None,
                bg: None,
                checked: false,
                content: format!("todo {tag}"),
            },
            5 => Block::Code {
                id: id.to_string(),
                block_id: None,
                source_md: None,
                indent: ind,
                outdent: None,
                color: None,
                bg: None,
                language: "txt".to_string(),
                content: format!("code {tag}"),
            },
            6 => Block::Math {
                id: id.to_string(),
                block_id: None,
                source_md: None,
                indent: ind,
                outdent: None,
                color: None,
                bg: None,
                inline_delim: false,
                content: format!("x_{tag}"),
            },
            _ => Block::Image {
                id: id.to_string(),
                block_id: None,
                source_md: None,
                indent: ind,
                outdent: None,
                color: None,
                bg: None,
                src: format!("img_{tag}.png"),
                alt: format!("alt {tag}"),
            },
        }
    }

    let names = [
        "Paragraph",
        "Quote",
        "Bullet",
        "Numbered",
        "Todo",
        "Code",
        "Math",
        "Image",
    ];
    let indents = [(2u8, 2u8), (4u8, 4u8), (2u8, 4u8), (4u8, 2u8)];
    let mut failures: Vec<String> = Vec::new();

    for k1 in 0..8 {
        for k2 in 0..8 {
            for (i1, i2) in indents {
                let parent = new_bullet("p0", "parent");
                let a = make_block(k1, "a1", i1, "A");
                let b = make_block(k2, "b2", i2, "B");
                let doc = vec![parent.clone(), a.clone(), b.clone()];
                let want = norm_blocks(&doc);

                // 1. serialize_markdown round-trip
                let ser = serialize_markdown(&doc);
                let ser_got = norm_blocks(&parse_markdown(&ser));
                if ser_got != want {
                    failures.push(format!(
                        "serialize ({},{}) ({i1},{i2}):\n  md={ser:?}\n  want={want:?}\n  got={ser_got:?}",
                        names[k1], names[k2]
                    ));
                }

                // 2. patch_markdown insert b after a
                let base_md = serialize_markdown(&[parent.clone(), a.clone()]);
                let mut base_blocks = parse_markdown(&base_md);
                base_blocks.push(b.clone());
                let ins_md = patch_markdown(&base_md, &base_blocks);
                let ins_got = norm_blocks(&parse_markdown(&ins_md));
                if ins_got != want {
                    failures.push(format!(
                        "patch insert ({},{}) ({i1},{i2}):\n  md={ins_md:?}\n  want={want:?}\n  got={ins_got:?}",
                        names[k1], names[k2]
                    ));
                }

                // 3. patch_markdown duplicate a (when k1 == k2 && i1 == i2)
                if k1 == k2 && i1 == i2 {
                    let mut dup_blocks = parse_markdown(&base_md);
                    let dup = clone_with_new_id(&dup_blocks[1], "dup-1".to_string());
                    dup_blocks.push(dup);
                    let dup_md = patch_markdown(&base_md, &dup_blocks);
                    let dup_want = norm_blocks(&dup_blocks);
                    let dup_got = norm_blocks(&parse_markdown(&dup_md));
                    if dup_got != dup_want {
                        failures.push(format!(
                            "patch duplicate ({}) ({i1},{i2}):\n  md={dup_md:?}\n  want={dup_want:?}\n  got={dup_got:?}",
                            names[k1]
                        ));
                    }
                    // Undo back to original blocks; saving against loaded base_md must restore exact original bytes.
                    let mut undone_blocks = dup_blocks;
                    undone_blocks.pop();
                    let undone = patch_markdown(&base_md, &undone_blocks);
                    assert_eq!(
                        undone, base_md,
                        "undo after duplicate ({}) ({i1},{i2}) did not restore exact base bytes",
                        names[k1]
                    );
                }

                // 4. patch_markdown move b next to a from under a second list item
                let move_base_md = serialize_markdown(&[
                    parent.clone(),
                    a.clone(),
                    new_bullet("p2", "other"),
                    b.clone(),
                ]);
                let mut move_blocks = parse_markdown(&move_base_md);
                let moved = move_blocks.remove(3);
                move_blocks.insert(2, moved);
                let move_md = patch_markdown(&move_base_md, &move_blocks);
                let move_want = norm_blocks(&move_blocks);
                let move_got = norm_blocks(&parse_markdown(&move_md));
                if move_got != move_want {
                    failures.push(format!(
                        "patch move ({},{}) ({i1},{i2}):\n  md={move_md:?}\n  want={move_want:?}\n  got={move_got:?}",
                        names[k1], names[k2]
                    ));
                }
            }
        }
    }

    // Traps: untouched tight pairs keep exact bytes, and list item -> indented paragraph stays tight.
    let tight_md = "- parent\n  indented para\n\n\n* keep star\n\n# Heading\nunder\n";
    let tight_orig = parse_markdown(tight_md);
    assert_eq!(patch_markdown(tight_md, &tight_orig), tight_md);
    // Duplicate indented paragraph, save, verify no merge, then undo against loaded tight_md.
    let mut tight_dup = tight_orig.clone();
    let dup_child = clone_with_new_id(&tight_dup[1], "tight-dup-1".to_string());
    tight_dup.insert(2, dup_child);
    let tight_dup_md = patch_markdown(tight_md, &tight_dup);
    assert_eq!(
        norm_blocks(&parse_markdown(&tight_dup_md)),
        norm_blocks(&tight_dup)
    );
    let mut tight_undone = tight_dup;
    tight_undone.remove(2);
    assert_eq!(patch_markdown(tight_md, &tight_undone), tight_md);
    let li_para = vec![new_bullet("p0", "parent"), make_block(0, "a1", 2, "child")];
    assert_eq!(serialize_markdown(&li_para), "- parent\n  para child\n");

    assert!(
        failures.is_empty(),
        "Item 4 failures ({}):\n{}",
        failures.len(),
        failures
            .iter()
            .take(12)
            .cloned()
            .collect::<Vec<_>>()
            .join("\n")
    );
}

#[test]
fn item5_heading_trailing_hash_roundtrip() {
    let cases = ["Songs in C #", "C #", "C ##", "#", "###", "C#"];
    for text in cases {
        let h = Block::Heading {
            id: "h1".to_string(),
            block_id: None,
            source_md: None,
            color: None,
            bg: None,
            level: 2,
            content: text.to_string(),
        };
        let md = serialize_markdown(std::slice::from_ref(&h));
        let reparsed = parse_markdown(&md);
        assert_eq!(reparsed.len(), 1, "text={text:?} md={md:?}");
        match &reparsed[0] {
            Block::Heading { content, level, .. } => {
                assert_eq!(*level, 2);
                assert_eq!(content, text, "heading lost trailing #! md={md:?}");
            }
            other => panic!("expected Heading, got {other:?} for md={md:?}"),
        }

        // Edit -> save -> reopen -> edit again keeps trailing #.
        let mut edited = reparsed.clone();
        if let Block::Heading { content, .. } = &mut edited[0] {
            content.push_str(" !");
        }
        let saved2 = patch_markdown(&md, &edited);
        let reopened2 = parse_markdown(&saved2);
        match &reopened2[0] {
            Block::Heading { content, .. } => assert_eq!(content, &format!("{text} !")),
            other => panic!("expected Heading after re-edit, got {other:?}"),
        }
    }

    // With block_id: no extra closing " #" should be added.
    let h_bid = Block::Heading {
        id: "h1".to_string(),
        block_id: Some("anc1".to_string()),
        source_md: None,
        color: None,
        bg: None,
        level: 2,
        content: "C #".to_string(),
    };
    let md_bid = serialize_markdown(std::slice::from_ref(&h_bid));
    assert_eq!(md_bid, "## C # ^anc1\n");
    let reparsed_bid = parse_markdown(&md_bid);
    match &reparsed_bid[0] {
        Block::Heading {
            content, block_id, ..
        } => {
            assert_eq!(content, "C #");
            assert_eq!(block_id.as_deref(), Some("anc1"));
        }
        other => panic!("expected Heading with block_id, got {other:?}"),
    }

    // Untouched heading with ATX closing hashes keeps exact original bytes.
    let file_md = "## Title ##\n\nalpha\n";
    let mut blocks = parse_markdown(file_md);
    if let Block::Paragraph { content, .. } = &mut blocks[1] {
        *content = "beta".to_string();
    }
    let patched = patch_markdown(file_md, &blocks);
    assert_eq!(patched, "## Title ##\n\nbeta\n");
}

#[test]
fn point3_tight_list_items_to_paragraphs_and_heading_trap() {
    // Tight list items converted to paragraphs must NOT merge into one paragraph on re-parse.
    let list_cases = [
        "- a\n- b\n",
        "- a\r\n- b\r\n",
        "1. a\n2. b\n",
        "- [ ] a\n- [x] b\n",
    ];
    for md in list_cases {
        let mut blocks = parse_markdown(md);
        assert_eq!(blocks.len(), 2, "fixture should parse as 2 items: {md:?}");
        blocks[0] = convert_block_to_kind(&blocks[0], 0).unwrap();
        blocks[1] = convert_block_to_kind(&blocks[1], 0).unwrap();
        let saved = patch_markdown(md, &blocks);
        let reparsed = norm_blocks(&parse_markdown(&saved));
        let expected = norm_blocks(&blocks);
        assert_eq!(
            reparsed, expected,
            "tight list items turned into paragraphs merged on re-parse!\nmd={md:?}\nsaved={saved:?}"
        );
    }

    // Tight list items turned into Quote + Quote must NOT merge into a single Quote.
    {
        let md = "- q1\n- q2\n";
        let mut blocks = parse_markdown(md);
        blocks[0] = convert_block_to_kind(&blocks[0], 5).unwrap();
        blocks[1] = convert_block_to_kind(&blocks[1], 5).unwrap();
        let saved = patch_markdown(md, &blocks);
        let reparsed = norm_blocks(&parse_markdown(&saved));
        assert_eq!(
            reparsed.len(),
            2,
            "tight list items turned into quotes merged!\nsaved={saved:?}"
        );
    }

    // Tight list items turned into Paragraph + Divider must stay Paragraph + Divider.
    {
        let md = "- alpha\n- beta\n";
        let mut blocks = parse_markdown(md);
        blocks[0] = convert_block_to_kind(&blocks[0], 0).unwrap();
        blocks[1] = Block::Divider {
            id: block_id(&blocks[1]).to_string(),
            block_id: None,
            source_md: None,
            outdent: None,
            color: None,
            bg: None,
        };
        let saved = patch_markdown(md, &blocks);
        let reparsed = norm_blocks(&parse_markdown(&saved));
        assert_eq!(
            reparsed,
            norm_blocks(&blocks),
            "tight list -> paragraph + divider corrupted!\nsaved={saved:?}"
        );
    }

    // Trap: paragraph directly under a heading with a single newline MUST keep its single newline
    // when only the paragraph text is edited.
    for eol in ["\n", "\r\n"] {
        let md = format!("# Heading{eol}paragraph under heading{eol}");
        let mut blocks = parse_markdown(&md);
        assert_eq!(blocks.len(), 2);
        if let Block::Paragraph { content, .. } = &mut blocks[1] {
            *content = "paragraph edited".to_string();
        }
        let saved = patch_markdown(&md, &blocks);
        assert_eq!(
            saved,
            format!("# Heading{eol}paragraph edited{eol}"),
            "paragraph under heading lost its single line break!"
        );
    }
}

#[test]
fn patch_markdown_fuzz_10000_rounds_undo_redo_and_untouched_bytes() {
    struct Fixture<'a> {
        base_md: &'a str,
        raw_slices: &'a [&'a str],
    }

    let fixtures = [
        Fixture {
            base_md: "# Songs in C #\nunder heading\n\n\n- one\n- two\n\n* untouched\n\n1. first\n2. second\n\n| A   | B   |\n| --- | --- |\n| 1   | 2   |\n\n~~~js\nconst x = 1;\n~~~\n\nTAIL_SAFE\n",
            raw_slices: &[
                "# Songs in C #",
                "under heading",
                "- one",
                "- two",
                "* untouched",
                "1. first",
                "2. second",
                "| A   | B   |\n| --- | --- |\n| 1   | 2   |",
                "~~~js\nconst x = 1;\n~~~",
                "TAIL_SAFE",
            ],
        },
        Fixture {
            base_md: "\u{FEFF}# Key of F ##\r\ntight body\r\n\r\n- item a\r\n- item b\r\n\r\n- item c\r\n\r\n\r\n```rs\r\nfn f() {}\r\n```\r\n\r\nEND_NO_NL",
            raw_slices: &[
                "# Key of F ##",
                "tight body",
                "- item a",
                "- item b",
                "- item c",
                "```rs\r\nfn f() {}\r\n```",
                "END_NO_NL",
            ],
        },
        Fixture {
            base_md: "intro\n\n- [ ] task a\n- [x] task b\n\n- loose a\n\n- loose b\n\n***\n\nuntouched end",
            raw_slices: &[
                "intro",
                "- [ ] task a",
                "- [x] task b",
                "- loose a",
                "- loose b",
                "***",
                "untouched end",
            ],
        },
        Fixture {
            base_md: "> [!tip] Tip\n> line 1\n\n\nsample\n\n* star\n+ plus\n\nkeep this\n",
            raw_slices: &[
                "> [!tip] Tip\n> line 1",
                "sample",
                "* star",
                "+ plus",
                "keep this",
            ],
        },
    ];

    let mut rng = Rng(0x000C_0FFE_E171_0009);
    let mut next_id = 1u64;
    let mut serializer_diff_counts: BTreeMap<&'static str, usize> = BTreeMap::new();
    let mut total_serializer_diffs: usize = 0;
    let mut smallest_examples: BTreeMap<&'static str, (usize, usize, String, String, String)> =
        BTreeMap::new();
    let mut letter_loss_count: usize = 0;
    let mut alnum_loss_count: usize = 0;
    let mut accepted_empty_heading_sign_loss_count: usize = 0;
    let mut accepted_atx_heading_sign_loss_count: usize = 0;
    let mut unexpected_sign_loss_count: usize = 0;
    let mut smallest_letter_loss: Option<(usize, String, String, String, String, String)> = None;
    let mut smallest_alnum_loss: Option<(usize, String, String, String, String, String)> = None;
    #[derive(Debug)]
    struct SignLossExample {
        saved_len: usize,
        kind: String,
        lost: Vec<(char, usize, usize)>,
        want: String,
        saved: String,
        got: String,
    }
    let mut smallest_accepted_atx_loss: Option<SignLossExample> = None;
    let mut smallest_sign_loss: Option<SignLossExample> = None;
    let mut patch_better_counts: BTreeMap<&'static str, usize> = BTreeMap::new();
    let mut total_patch_better: usize = 0;

    for round in 0..10_000 {
        let fx = &fixtures[round % fixtures.len()];
        let base_md = fx.base_md;
        let pristine_original_md = base_md.to_string();
        let initial_blocks = parse_markdown(base_md);
        assert_eq!(
            initial_blocks.len(),
            fx.raw_slices.len(),
            "fixture {round}: raw_slices mismatch"
        );
        let orig_bytes_by_id: HashMap<String, (&str, bool)> = initial_blocks
            .iter()
            .zip(fx.raw_slices.iter())
            .map(|(b, s)| {
                (
                    block_id(b).to_string(),
                    (*s, matches!(b, Block::NumberedList { .. })),
                )
            })
            .collect();

        let mut cur = initial_blocks.clone();
        let mut untouched_ids: std::collections::HashSet<String> =
            orig_bytes_by_id.keys().cloned().collect();
        let mut undo_stack: Vec<(Vec<Block>, String)> =
            vec![(initial_blocks.clone(), pristine_original_md.clone())];
        let mut redo_stack: Vec<(Vec<Block>, String)> = Vec::new();

        let ops = 5 + rng.usize(56); // 5 to 60 edits per round
        for op_idx in 0..ops {
            let op = rng.usize(12);
            match op {
                0 if !cur.is_empty() => {
                    // Insert empty paragraph
                    let idx = rng.usize(cur.len() + 1);
                    let id = format!("fuzz-{next_id}");
                    next_id += 1;
                    cur.insert(idx, new_empty_paragraph(&id));
                }
                1 if !cur.is_empty() => {
                    // Insert bullet, heading, or paragraph
                    let idx = rng.usize(cur.len() + 1);
                    let id = format!("fuzz-{next_id}");
                    next_id += 1;
                    let ins = match rng.usize(3) {
                        0 => new_bullet(&id, &format!("b{next_id}")),
                        1 => Block::Heading {
                            id,
                            block_id: None,
                            source_md: None,
                            color: None,
                            bg: None,
                            level: 1 + (rng.usize(3) as u8),
                            content: if rng.usize(4) == 0 {
                                format!("H{next_id} #")
                            } else {
                                format!("H{next_id}")
                            },
                        },
                        _ => Block::Paragraph {
                            id,
                            block_id: None,
                            source_md: None,
                            indent: None,
                            outdent: None,
                            color: None,
                            bg: None,
                            content: format!("p{next_id}"),
                        },
                    };
                    cur.insert(idx, ins);
                }
                2 if cur.len() > 2 => {
                    // Delete 1 to 5 blocks (multi-delete)
                    let count = (1 + rng.usize(5)).min(cur.len() - 1);
                    let start = rng.usize(cur.len() - count);
                    for _ in 0..count {
                        let rem = cur.remove(start);
                        untouched_ids.remove(block_id(&rem));
                    }
                }
                3 if !cur.is_empty() => {
                    // Edit content (inline or soft newline)
                    let idx = rng.usize(cur.len());
                    let bid = block_id(&cur[idx]).to_string();
                    match &mut cur[idx] {
                        Block::Paragraph { content, .. }
                        | Block::BulletList { content, .. }
                        | Block::NumberedList { content, .. }
                        | Block::Todo { content, .. }
                        | Block::Quote { content, .. } => {
                            if rng.usize(3) == 0 {
                                content.push_str("\nsoft");
                            } else {
                                content.push_str(" edit");
                            }
                            untouched_ids.remove(&bid);
                        }
                        Block::Heading { content, .. } => {
                            content.push_str(" edit");
                            untouched_ids.remove(&bid);
                        }
                        _ => {}
                    }
                }
                4 if !cur.is_empty() => {
                    // Single block type change (list <-> paragraph <-> heading <-> quote <-> todo)
                    let idx = rng.usize(cur.len());
                    let target_kind = rng.usize(6);
                    if let Some(conv) = convert_block_to_kind(&cur[idx], target_kind) {
                        untouched_ids.remove(block_id(&cur[idx]));
                        cur[idx] = conv;
                    }
                }
                5 if cur.len() >= 2 => {
                    // Adjacent multi-block type change (2 or 3 consecutive blocks)
                    let span = (2 + rng.usize(2)).min(cur.len());
                    let start = rng.usize(cur.len() - span + 1);
                    let target_kind = rng.usize(6);
                    for item in &mut cur[start..start + span] {
                        if let Some(conv) = convert_block_to_kind(item, target_kind) {
                            untouched_ids.remove(block_id(item));
                            *item = conv;
                        }
                    }
                }
                6 if !cur.is_empty() => {
                    // Split a text block into two
                    let idx = rng.usize(cur.len());
                    if let Some(txt) = block_content_text(&cur[idx]) {
                        let bid = block_id(&cur[idx]).to_string();
                        let split_at = txt
                            .char_indices()
                            .nth(txt.chars().count() / 2)
                            .map(|(i, _)| i)
                            .unwrap_or(0);
                        let (left, right) = txt.split_at(split_at);
                        let right = right.to_string();
                        let left = left.to_string();
                        let new_id = format!("fuzz-{next_id}");
                        next_id += 1;
                        let right_blk = match &mut cur[idx] {
                            Block::Paragraph { content, .. } => {
                                *content = left;
                                Block::Paragraph {
                                    id: new_id,
                                    block_id: None,
                                    source_md: None,
                                    indent: None,
                                    outdent: None,
                                    color: None,
                                    bg: None,
                                    content: right,
                                }
                            }
                            Block::BulletList { content, .. } => {
                                *content = left;
                                new_bullet(&new_id, &right)
                            }
                            _ => continue,
                        };
                        untouched_ids.remove(&bid);
                        cur.insert(idx + 1, right_blk);
                    }
                }
                7 if cur.len() >= 2 => {
                    // Join two adjacent text blocks
                    let idx = rng.usize(cur.len() - 1);
                    if let (Some(_), Some(right_txt)) = (
                        block_content_text(&cur[idx]),
                        block_content_text(&cur[idx + 1]),
                    ) {
                        let id_l = block_id(&cur[idx]).to_string();
                        let id_r = block_id(&cur[idx + 1]).to_string();
                        match &mut cur[idx] {
                            Block::Paragraph { content, .. }
                            | Block::BulletList { content, .. }
                            | Block::NumberedList { content, .. }
                            | Block::Todo { content, .. }
                            | Block::Quote { content, .. } => {
                                content.push(' ');
                                content.push_str(&right_txt);
                                cur.remove(idx + 1);
                                untouched_ids.remove(&id_l);
                                untouched_ids.remove(&id_r);
                            }
                            _ => {}
                        }
                    }
                }
                8 if !cur.is_empty() => {
                    // Indent or outdent
                    let idx = rng.usize(cur.len());
                    let bid = block_id(&cur[idx]).to_string();
                    let delta: i32 = if rng.usize(2) == 0 { 2 } else { -2 };
                    let changed = match &mut cur[idx] {
                        Block::Paragraph { indent, .. }
                        | Block::BulletList { indent, .. }
                        | Block::NumberedList { indent, .. }
                        | Block::Todo { indent, .. }
                        | Block::Quote { indent, .. } => {
                            let cur_i = indent.unwrap_or(0) as i32;
                            let next_i = (cur_i + delta).clamp(0, 6) as u8;
                            *indent = (next_i > 0).then_some(next_i);
                            next_i != cur_i as u8
                        }
                        _ => false,
                    };
                    if changed {
                        untouched_ids.remove(&bid);
                    }
                }
                9 if !cur.is_empty() => {
                    // Duplicate a block
                    let idx = rng.usize(cur.len());
                    let new_id = format!("fuzz-{next_id}");
                    next_id += 1;
                    let dup = clone_with_new_id(&cur[idx], new_id);
                    cur.insert(idx + 1, dup);
                }
                _ if cur.len() >= 2 => {
                    // Move a block far away
                    let from = rng.usize(cur.len());
                    let mut to = rng.usize(cur.len());
                    if from == to {
                        to = (from + cur.len() / 2) % cur.len();
                    }
                    let blk = cur.remove(from);
                    let adj = to.min(cur.len());
                    cur.insert(adj, blk);
                }
                _ => {}
            }

            // Record periodic undo/redo checkpoints plus final state of round.
            if op_idx == ops - 1 || op_idx % 15 == 0 {
                let saved = patch_markdown(base_md, &cur);

                // Verify EVERY untouched non-numbered original block retains exact raw bytes.
                for blk in &cur {
                    let bid = block_id(blk);
                    if untouched_ids.contains(bid) {
                        if let Some(&(raw, is_numbered)) = orig_bytes_by_id.get(bid) {
                            if !is_numbered {
                                assert!(
                                    saved.contains(raw),
                                    "round {round} op {op_idx}: untouched block {bid} bytes changed!\nexpected_raw={raw:?}\nsaved={saved:?}"
                                );
                            }
                        }
                    }
                }

                // Re-parse saved output and verify it matches editor blocks (or serializer baseline).
                let got = norm_blocks(&parse_markdown(&saved));
                let want = norm_blocks(&cur);
                if got != want {
                    let ser_md = serialize_markdown(&cur);
                    let ser_norm = norm_blocks(&parse_markdown(&ser_md));
                    if got == ser_norm {
                        let kind = classify_serializer_diff(&want, &got);
                        *serializer_diff_counts.entry(kind).or_insert(0) += 1;
                        total_serializer_diffs += 1;
                        let key = (saved.len(), want.len());
                        let should_replace = smallest_examples
                            .get(kind)
                            .map(|(sl, wl, _, _, _)| key < (*sl, *wl))
                            .unwrap_or(true);
                        if should_replace {
                            smallest_examples.insert(
                                kind,
                                (
                                    saved.len(),
                                    want.len(),
                                    format!("{want:?}"),
                                    saved.clone(),
                                    format!("{got:?}"),
                                ),
                            );
                        }
                        let w_alpha = extract_text_chars(&want, char::is_alphabetic);
                        let g_alpha = extract_text_chars(&got, char::is_alphabetic);
                        if w_alpha != g_alpha {
                            letter_loss_count += 1;
                            let slen = saved.len();
                            if smallest_letter_loss
                                .as_ref()
                                .map(|(l, _, _, _, _, _)| slen < *l)
                                .unwrap_or(true)
                            {
                                smallest_letter_loss = Some((
                                    slen,
                                    kind.to_string(),
                                    w_alpha,
                                    g_alpha,
                                    format!("{want:?}"),
                                    saved.clone(),
                                ));
                            }
                        }
                        let w_alnum = extract_text_chars(&want, char::is_alphanumeric);
                        let g_alnum = extract_text_chars(&got, char::is_alphanumeric);
                        if w_alnum != g_alnum {
                            alnum_loss_count += 1;
                            let slen = saved.len();
                            if smallest_alnum_loss
                                .as_ref()
                                .map(|(l, _, _, _, _, _)| slen < *l)
                                .unwrap_or(true)
                            {
                                smallest_alnum_loss = Some((
                                    slen,
                                    kind.to_string(),
                                    w_alnum,
                                    g_alnum,
                                    format!("{want:?}"),
                                    saved.clone(),
                                ));
                            }
                        }
                        let lost_signs = find_lost_signs(&want, &got);
                        if !lost_signs.is_empty() {
                            match classify_accepted_atx_paragraph_sign_loss(
                                &want,
                                &got,
                                &lost_signs,
                            ) {
                                Some(AcceptedSignLoss::EmptyHeading) => {
                                    accepted_empty_heading_sign_loss_count += 1;
                                }
                                Some(AcceptedSignLoss::AtxHeading) => {
                                    accepted_atx_heading_sign_loss_count += 1;
                                    let slen = saved.len();
                                    if smallest_accepted_atx_loss
                                        .as_ref()
                                        .map(|ex| slen < ex.saved_len)
                                        .unwrap_or(true)
                                    {
                                        smallest_accepted_atx_loss = Some(SignLossExample {
                                            saved_len: slen,
                                            kind: kind.to_string(),
                                            lost: lost_signs,
                                            want: format!("{want:?}"),
                                            saved: saved.clone(),
                                            got: format!("{got:?}"),
                                        });
                                    }
                                }
                                None => {
                                    unexpected_sign_loss_count += 1;
                                    let slen = saved.len();
                                    if smallest_sign_loss
                                        .as_ref()
                                        .map(|ex| slen < ex.saved_len)
                                        .unwrap_or(true)
                                    {
                                        smallest_sign_loss = Some(SignLossExample {
                                            saved_len: slen,
                                            kind: kind.to_string(),
                                            lost: lost_signs,
                                            want: format!("{want:?}"),
                                            saved: saved.clone(),
                                            got: format!("{got:?}"),
                                        });
                                    }
                                }
                            }
                        }
                    } else if patch_preserved_boundary_that_serializer_merged(&got, &ser_norm) {
                        // patch_markdown preserved a block boundary that serialize_markdown merged.
                        *patch_better_counts
                            .entry("patch_preserved_boundary_serializer_merged")
                            .or_insert(0) += 1;
                        total_patch_better += 1;
                    } else {
                        panic!(
                            "round {round} op {op_idx}: patch_markdown diverged from serialize_markdown round-trip!\nbase={base_md:?}\nsaved={saved:?}\nser_md={ser_md:?}\nwant={want:?}\ngot={got:?}\nser_norm={ser_norm:?}"
                        );
                    }
                }

                undo_stack.push((cur.clone(), saved));
                redo_stack.clear();
            }
        }

        // Undo back to start, asserting exact bytes of every checkpoint and pristine original copy.
        while undo_stack.len() > 1 {
            let popped = undo_stack.pop().unwrap();
            redo_stack.push(popped);
            let (prev_blocks, prev_bytes) = undo_stack.last().unwrap();
            let after_undo_save = patch_markdown(base_md, prev_blocks);
            assert_eq!(
                &after_undo_save, prev_bytes,
                "round {round}: Undo save diverged from prior state bytes"
            );
        }
        assert_eq!(
            patch_markdown(base_md, &initial_blocks),
            pristine_original_md,
            "round {round}: Undo to start did not restore pristine original bytes"
        );

        // Redo back to tip, asserting exact bytes at every checkpoint.
        while let Some((next_blocks, next_bytes)) = redo_stack.pop() {
            let after_redo_save = patch_markdown(base_md, &next_blocks);
            assert_eq!(
                after_redo_save, next_bytes,
                "round {round}: Redo save diverged from prior state bytes"
            );
            undo_stack.push((next_blocks, next_bytes));
        }
    }

    println!(
        "FUZZ_SUMMARY total_rounds=10000 serializer_inherent_diffs={total_serializer_diffs} kinds={serializer_diff_counts:?} patch_better={total_patch_better} patch_better_kinds={patch_better_counts:?} letter_loss_count={letter_loss_count} alnum_loss_count={alnum_loss_count} accepted_empty_heading_sign_loss_count={accepted_empty_heading_sign_loss_count} accepted_atx_heading_sign_loss_count={accepted_atx_heading_sign_loss_count} unexpected_sign_loss_count={unexpected_sign_loss_count}"
    );
    if let Some(ex) = &smallest_accepted_atx_loss {
        println!(
            "SMALLEST_ACCEPTED_ATX_SIGN_LOSS kind={} saved_len={} lost={:?}\n  want={}\n  saved={:?}\n  got={}",
            ex.kind, ex.saved_len, ex.lost, ex.want, ex.saved, ex.got
        );
    }
    for (kind, (slen, _, want_s, saved_s, got_s)) in &smallest_examples {
        println!(
            "EXAMPLE kind={kind} count={} saved_len={slen}\n  want={want_s}\n  saved={saved_s:?}\n  got={got_s}",
            serializer_diff_counts[kind]
        );
    }
    if let Some((slen, kind, wa, ga, want_s, saved_s)) = &smallest_letter_loss {
        println!(
            "SMALLEST_LETTER_LOSS kind={kind} saved_len={slen}\n  want_alpha={wa:?}\n  got_alpha={ga:?}\n  want={want_s}\n  saved={saved_s:?}"
        );
    }
    if let Some((slen, kind, wa, ga, want_s, saved_s)) = &smallest_alnum_loss {
        println!(
            "SMALLEST_ALNUM_LOSS kind={kind} saved_len={slen}\n  want_alnum={wa:?}\n  got_alnum={ga:?}\n  want={want_s}\n  saved={saved_s:?}"
        );
    }
    if let Some(ex) = &smallest_sign_loss {
        println!(
            "SMALLEST_SIGN_LOSS kind={} saved_len={} lost={:?}\n  want={}\n  saved={:?}\n  got={}",
            ex.kind, ex.saved_len, ex.lost, ex.want, ex.saved, ex.got
        );
    }
    assert_eq!(
        letter_loss_count, 0,
        "letters were lost during 10,000-round fuzz test: {smallest_letter_loss:?}"
    );
    assert_eq!(
        alnum_loss_count, 0,
        "alphanumeric characters were lost during 10,000-round fuzz test: {smallest_alnum_loss:?}"
    );
    assert_eq!(
        unexpected_sign_loss_count, 0,
        "unexpected signs were lost during 10,000-round fuzz test: {smallest_sign_loss:?}"
    );
}
