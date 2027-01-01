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

use super::*;

#[test]
fn round_trip_headings_paragraphs_code_and_links() {
    let md = "\
# Project Overview

This has **bold text**, `inline code`, and a [[notes/plan|Plan]] link.

## Architecture

```rust
fn main() {
    println!(\"hello\");
}
```

### Next Steps

Line one
Line two
";

    let blocks = parse_markdown(md);
    assert_eq!(blocks.len(), 6);
    assert!(matches!(
        &blocks[0],
        Block::Heading { level: 1, content, .. } if content == "Project Overview"
    ));
    assert!(matches!(
        &blocks[1],
        Block::Paragraph { content, .. }
            if content == "This has **bold text**, `inline code`, and a [[notes/plan|Plan]] link."
    ));
    assert!(matches!(
        &blocks[3],
        Block::Code { language, content, .. }
            if language == "rust" && content.contains("println!")
    ));
    assert!(matches!(
        &blocks[5],
        Block::Paragraph { content, .. } if content == "Line one\nLine two"
    ));

    let serialized = serialize_markdown(&blocks);
    assert_eq!(serialized, md);
}

#[test]
fn code_block_containing_triple_backticks_uses_longer_fence() {
    let blocks = vec![Block::Code {
        id: "b-1".into(),
        block_id: None,
        source_md: None,
        indent: None,
        outdent: None,
        color: None,
        bg: None,
        language: "markdown".into(),
        content: "```js\nconsole.log(1)\n```".into(),
    }];
    let md = serialize_markdown(&blocks);
    assert!(md.starts_with("````markdown\n"));
    assert!(md.trim_end().ends_with("````"));

    let reparsed = parse_markdown(&md);
    assert_eq!(reparsed.len(), 1);
    assert_eq!(
        reparsed[0],
        Block::Code {
            id: "b-1".into(),
            block_id: None,
            source_md: None,
            indent: None,
            outdent: None,
            color: None,
            bg: None,
            language: "markdown".into(),
            content: "```js\nconsole.log(1)\n```".into(),
        }
    );
}

#[test]
fn empty_markdown_parses_to_single_empty_paragraph_and_serializes_empty() {
    let blocks = parse_markdown("");
    assert_eq!(blocks.len(), 1);
    assert!(matches!(
        &blocks[0],
        Block::Paragraph { content, .. } if content.is_empty()
    ));
    assert_eq!(serialize_markdown(&blocks), "");
}

#[test]
fn details_html_block_round_trips_losslessly_as_raw_markdown() {
    let md = "<details>\n<summary>Legacy Section</summary>\n\nBody text\n\n</details>\n";
    let blocks = parse_markdown(md);
    assert_eq!(blocks.len(), 1);
    assert!(matches!(
        &blocks[0],
        Block::RawMarkdown { raw, .. } if raw.contains("<summary>Legacy Section</summary>") && raw.contains("Body text")
    ));
    assert_eq!(serialize_markdown(&blocks), md);
}

#[test]
fn extract_links_strips_titles_and_resolves_reference_links() {
    let md = "\
[Guide](./note.md \"Title\")
[Alias][id]
[id]: folder/note.md \"optional title\"
";
    let targets = extract_link_targets(md);
    assert_eq!(
        targets,
        vec!["note.md".to_string(), "folder/note.md".to_string()]
    );
}

#[test]
fn extract_links_skips_code_blocks_and_inline_code() {
    let md = "\
See [[hero]] and [[folder/plan|My Plan]] and [Guide](docs/guide.md).
Ignore `[[in_inline_code]]` and [ext](https://example.com).

```md
[[inside_code_block]]
```
";
    let links = extract_links(md);
    assert_eq!(
        links,
        vec![
            ExtractedLink {
                target: "hero".into(),
                label: None
            },
            ExtractedLink {
                target: "folder/plan".into(),
                label: Some("My Plan".into())
            },
            ExtractedLink {
                target: "docs/guide.md".into(),
                label: Some("Guide".into())
            },
        ]
    );
}

#[test]
fn rewrite_wikilinks_updates_outside_code_only() {
    let md = "\
Link [[notes/old]] and [[old|Custom]] and `[[notes/old]]`.

```
[[notes/old]]
```
";
    let res = rewrite_wikilinks(
        md,
        "notes/old",
        "old",
        "notes/new_name",
        BasenameMatch::UniqueOnly,
    );
    assert!(res.changed);
    assert!(res
        .markdown
        .contains("Link [[notes/new_name]] and [[notes/new_name|Custom]]"));
    assert!(res.markdown.contains("`[[notes/old]]`"));
    assert!(res.markdown.contains("```\n[[notes/old]]\n```"));
}

#[test]
fn image_blocks_parse_and_round_trip() {
    let md = "\
# Screenshots

![caption](assets/shot.png)

![](<assets/my shot.png>)
";
    let blocks = parse_markdown(md);
    assert_eq!(blocks.len(), 3);
    assert!(matches!(
        &blocks[1],
        Block::Image { src, alt, .. } if src == "assets/shot.png" && alt == "caption"
    ));
    assert!(matches!(
        &blocks[2],
        Block::Image { src, alt, .. } if src == "assets/my shot.png" && alt.is_empty()
    ));
    assert_eq!(serialize_markdown(&blocks), md);

    let wikilink_image_blocks = parse_markdown("![[assets/pic.png|Diagram]]\n");
    assert!(matches!(
        &wikilink_image_blocks[0],
        Block::Image { src, alt, .. } if src == "assets/pic.png" && alt == "Diagram"
    ));
    assert!(extract_links("See ![[assets/pic.png|Diagram]] and [[hero]].").len() == 1);
}

#[test]
fn lazy_block_ids_round_trip_without_polluting_normal_blocks() {
    let md = "\
# Architecture ^head1a

Plain block without id

Tagged paragraph ^para9z

```sql
SELECT * FROM test;
```
^code7k

![Shot](assets/shot.png)
^img2m4
";
    let blocks = parse_markdown(md);
    assert_eq!(blocks.len(), 5);
    assert!(matches!(
        &blocks[0],
        Block::Heading { block_id: Some(bid), content, .. } if bid == "head1a" && content == "Architecture"
    ));
    assert!(matches!(
        &blocks[1],
        Block::Paragraph { block_id: None, content, .. } if content == "Plain block without id"
    ));
    assert!(matches!(
        &blocks[2],
        Block::Paragraph { block_id: Some(bid), content, .. } if bid == "para9z" && content == "Tagged paragraph"
    ));
    assert!(matches!(
        &blocks[3],
        Block::Code { block_id: Some(bid), language, .. } if bid == "code7k" && language == "sql"
    ));
    assert!(matches!(
        &blocks[4],
        Block::Image { block_id: Some(bid), src, .. } if bid == "img2m4" && src == "assets/shot.png"
    ));

    assert_eq!(serialize_markdown(&blocks), md);
}

#[test]
fn outdent_comments_round_trip_cleanly() {
    let md = "\
# Section

Normal indented text

<!-- outdent:1 -->
Top-level text

<!-- outdent:1 -->
```sql
SELECT 1;
```

<!-- outdent:1 -->
![Pic](assets/pic.png)
";
    let blocks = parse_markdown(md);
    assert_eq!(blocks.len(), 5);
    assert!(matches!(
        &blocks[1],
        Block::Paragraph { outdent: None, content, .. } if content == "Normal indented text"
    ));
    assert!(matches!(
        &blocks[2],
        Block::Paragraph { outdent: Some(1), content, .. } if content == "Top-level text"
    ));
    assert!(matches!(
        &blocks[3],
        Block::Code { outdent: Some(1), language, .. } if language == "sql"
    ));
    assert!(matches!(
        &blocks[4],
        Block::Image { outdent: Some(1), src, .. } if src == "assets/pic.png"
    ));

    assert_eq!(serialize_markdown(&blocks), md);
}

#[test]
fn list_nested_images_round_trip_and_preserve_numbered_sequence() {
    let bullet_md = "\
- Item one
  ![pic](_assets/images/a.png)
- Item two
";
    let bullet_blocks = parse_markdown(bullet_md);
    assert_eq!(bullet_blocks.len(), 3);
    assert!(matches!(
        &bullet_blocks[1],
        Block::Image { indent: Some(2), src, alt, .. } if src == "_assets/images/a.png" && alt == "pic"
    ));
    assert_eq!(serialize_markdown(&bullet_blocks), bullet_md);

    let numbered_md = "\
1. First step
  ![pic](_assets/images/a.png)
2. Second step
";
    let numbered_blocks = parse_markdown(numbered_md);
    assert_eq!(numbered_blocks.len(), 3);
    assert!(matches!(
        &numbered_blocks[1],
        Block::Image { indent: Some(2), src, .. } if src == "_assets/images/a.png"
    ));
    assert!(matches!(
        &numbered_blocks[2],
        Block::NumberedList { start: None, content, .. } if content == "Second step"
    ));
    assert_eq!(serialize_markdown(&numbered_blocks), numbered_md);

    let styled_md = "\
# Section

<!-- outdent:1 -->
  ![pic](_assets/images/a.png)
^img77a
";
    let styled_blocks = parse_markdown(styled_md);
    assert_eq!(styled_blocks.len(), 2);
    assert!(matches!(
        &styled_blocks[1],
        Block::Image {
            block_id: Some(bid),
            indent: Some(2),
            outdent: Some(1),
            src,
            ..
        } if bid == "img77a" && src == "_assets/images/a.png"
    ));
    assert_eq!(serialize_markdown(&styled_blocks), styled_md);
}

#[test]
fn table_blocks_parse_and_round_trip() {
    let md = "\
# Data

| Feature | Status | Link | Notes |
| --- | :---: | :--- | ---: |
| **Tables** | `ready` | [[notes/plan|Plan]] | a \\| b<br>line2 |
| ==Highlights== | done | [[hero]] | 100 |
";
    let blocks = parse_markdown(md);
    assert_eq!(blocks.len(), 2);
    match &blocks[1] {
        Block::Table {
            alignments, rows, ..
        } => {
            assert_eq!(alignments, &vec!["", "center", "left", "right"]);
            assert_eq!(rows.len(), 3);
            assert_eq!(rows[0], vec!["Feature", "Status", "Link", "Notes"]);
            assert_eq!(
                rows[1],
                vec![
                    "**Tables**",
                    "`ready`",
                    "[[notes/plan|Plan]]",
                    "a | b\nline2"
                ]
            );
            assert_eq!(rows[2], vec!["==Highlights==", "done", "[[hero]]", "100"]);
        }
        other => panic!("expected table block, got {other:?}"),
    }

    assert_eq!(serialize_markdown(&blocks), md);
}

#[test]
fn table_with_block_id_and_outdent_round_trips() {
    let md = "\
# Section

<!-- outdent:1 -->
| Key | Value |
| --- | --- |
| A | 1 |
^tbl9a2
";
    let blocks = parse_markdown(md);
    assert_eq!(blocks.len(), 2);
    assert!(matches!(
        &blocks[1],
        Block::Table {
            block_id: Some(bid),
            outdent: Some(1),
            rows,
            ..
        } if bid == "tbl9a2" && rows.len() == 2
    ));
    assert_eq!(serialize_markdown(&blocks), md);
}

#[test]
fn table_normalizes_ragged_rows_and_ignores_setext_heading() {
    let md = "\
Not A Table
---

| Only |
| --- |
| Val |

| A | B |
| --- | --- |
| 1 |
| 2 | 3 | extra |
";
    let blocks = parse_markdown(md);
    assert_eq!(blocks.len(), 3);
    assert!(matches!(&blocks[0], Block::Paragraph { .. }));
    assert!(matches!(
        &blocks[1],
        Block::Table { rows, .. } if rows == &vec![vec!["Only"], vec!["Val"]]
    ));
    assert!(matches!(
        &blocks[2],
        Block::Table { rows, .. } if rows == &vec![
            vec!["A", "B"],
            vec!["1", ""],
            vec!["2", "3", "extra"]
        ]
    ));
}

#[test]
fn table_wikilinks_extract_and_rewrite() {
    let md = "\
| Item | Ref |
| --- | --- |
| Spec | [[notes/old|Old Spec]] |
";
    let links = extract_links(md);
    assert_eq!(
        links,
        vec![ExtractedLink {
            target: "notes/old".into(),
            label: Some("Old Spec".into()),
        }]
    );

    let res = rewrite_wikilinks(
        md,
        "notes/old",
        "old",
        "notes/new_spec",
        BasenameMatch::UniqueOnly,
    );
    assert!(res.changed);
    assert!(res
        .markdown
        .contains("| Spec | [[notes/new_spec|Old Spec]] |"));
}

#[test]
fn table_col_widths_and_outdent_round_trip() {
    let md = "\
# Section

<!-- outdent:1 -->
<!-- col-widths:180,460 -->
| Topic | Confirmed direction |
| --- | --- |
| Architecture | Reusable Rust engine library |
";
    let blocks = parse_markdown(md);
    assert_eq!(blocks.len(), 2);
    assert!(matches!(
        &blocks[1],
        Block::Table {
            outdent: Some(1),
            col_widths,
            rows,
            ..
        } if col_widths == &vec![180, 460] && rows.len() == 2
    ));
    assert_eq!(serialize_markdown(&blocks), md);

    let plain_md = "\
| A | B |
| --- | --- |
| 1 | 2 |
";
    let plain_blocks = parse_markdown(plain_md);
    assert!(matches!(
        &plain_blocks[0],
        Block::Table { col_widths, .. } if col_widths.is_empty()
    ));
    assert!(!serialize_markdown(&plain_blocks).contains("col-widths"));
}

#[test]
fn block_colors_round_trip_across_block_types() {
    let md = "\
<!-- style:bg=blue -->
# Colored Heading

<!-- style:color=red;bg=yellow -->
Highlighted warning text

<!-- outdent:1 -->
<!-- style:color=green -->
Top-level green note

<!-- style:bg=gray -->
<!-- col-widths:140,320 -->
| Key | Value |
| --- | --- |
| A | 1 |
^tblc1

Plain uncolored block
";
    let blocks = parse_markdown(md);
    assert_eq!(blocks.len(), 5);
    assert!(matches!(
        &blocks[0],
        Block::Heading { color: None, bg: Some(b), content, .. } if b == "blue" && content == "Colored Heading"
    ));
    assert!(matches!(
        &blocks[1],
        Block::Paragraph { color: Some(c), bg: Some(b), content, .. } if c == "red" && b == "yellow" && content == "Highlighted warning text"
    ));
    assert!(matches!(
        &blocks[2],
        Block::Paragraph { outdent: Some(1), color: Some(c), bg: None, .. } if c == "green"
    ));
    assert!(matches!(
        &blocks[3],
        Block::Table { block_id: Some(bid), bg: Some(b), col_widths, .. } if bid == "tblc1" && b == "gray" && col_widths == &vec![140, 320]
    ));
    assert!(matches!(
        &blocks[4],
        Block::Paragraph { color: None, bg: None, content, .. } if content == "Plain uncolored block"
    ));

    let serialized = serialize_markdown(&blocks);
    assert_eq!(serialized, md);
    assert!(!serialize_markdown(&[blocks[4].clone()]).contains("<!-- style:"));
}

#[test]
fn lists_todos_quotes_and_dividers_round_trip() {
    let md = "\
- First bullet
- Second bullet ^bul2a

1. Step one
2. Step two

- [ ] Unchecked task
- [x] Done task ^todo9

> Quoted line one
> Quoted line two ^quo4a

---
^div7b
";
    let blocks = parse_markdown(md);
    assert_eq!(blocks.len(), 8);
    assert!(matches!(
        &blocks[0],
        Block::BulletList { block_id: None, content, .. } if content == "First bullet"
    ));
    assert!(matches!(
        &blocks[1],
        Block::BulletList { block_id: Some(bid), content, .. } if bid == "bul2a" && content == "Second bullet"
    ));
    assert!(matches!(
        &blocks[2],
        Block::NumberedList { content, .. } if content == "Step one"
    ));
    assert!(matches!(
        &blocks[3],
        Block::NumberedList { content, .. } if content == "Step two"
    ));
    assert!(matches!(
        &blocks[4],
        Block::Todo { checked: false, content, .. } if content == "Unchecked task"
    ));
    assert!(matches!(
        &blocks[5],
        Block::Todo { checked: true, block_id: Some(bid), content, .. } if bid == "todo9" && content == "Done task"
    ));
    assert!(matches!(
        &blocks[6],
        Block::Quote { block_id: Some(bid), content, .. } if bid == "quo4a" && content == "Quoted line one\nQuoted line two"
    ));
    assert!(matches!(
        &blocks[7],
        Block::Divider { block_id: Some(bid), .. } if bid == "div7b"
    ));

    assert_eq!(serialize_markdown(&blocks), md);
}

#[test]
fn corpus_rich_document_round_trips_losslessly() {
    let md = "\
<!-- style:bg=blue -->
# Top Heading H1 ^hd1a

## Section Two **Bold** `code` ==mark== [[target|Alias]] ^hd2b

### Subsection H3

#### Detail H4

##### Minor H5

###### Deep H6

Paragraph with **bold**, *italic*, `inline code`, <span data-color=\"green\" data-bg=\"yellow\">colored</span>, and [[notes/spec#Section|Spec Link]].
Second line of same paragraph with math 2^10 and foo^bar_baz intact. ^par1a

<!-- outdent:1 -->
<!-- style:color=purple -->
Outdented colored callout paragraph.

- Alpha bullet with [[page#^anc1]]
- Beta bullet with `x = 1` ^bul9c

1. First ordered item
2. Second ordered item with ==highlight== ^num2d

- [ ] Open action item
- [x] Completed action item ^tod3e

> Quote first line
>
> Quote third line with **emphasis** ^quo8f

---
^div1g

![Diagram \\[v2\\]](<assets/my diagram.png>)
^img4h

````rust
fn demo() {
    println!(\"nested ```ticks``` inside code\");
}
````
^cod5i

<!-- outdent:1 -->
<!-- style:color=blue -->
<!-- col-widths:160,240,180,140 -->
| Left | Center | Right | Default |
| :--- | :---: | ---: | --- |
| [[hero]] | **strong** | a \\| b | line 1<br>line 2 |
| `code` | *em* | 42 | ==ok== |
^tbl6j
";

    let blocks = parse_markdown(md);
    let serialized = serialize_markdown(&blocks);
    assert_eq!(serialized, md);
    // Second round-trip must produce the exact same blocks and Markdown
    let reparsed = parse_markdown(&serialized);
    assert_eq!(serialize_markdown(&reparsed), md);
}

#[test]
fn corpus_idempotency_and_edge_cases_never_drift() {
    let samples = [
        "",
        "   \n\n  \r\n",
        "---\ntitle: Frontmatter Note\ntags: [rust, graph]\n---\n\n# Body\n\nContent here.\n",
        "Line one\r\nLine two\r\n\r\n- Item A\r\n- Item B\r\n",
        "~~~python\ndef hello():\n    return 'tilde fence'\n~~~\n",
        "- Outer item\n  - Indented bullet\n    1. Nested numbered\n",
        "<!-- custom user comment -->\n\nParagraph after comment.\n",
        "> Quote with code lookalike\n> ```not a fence```\n\n```\nactual fence\n```\n",
        "Prose with exponents 2^10, foo^bar, and short ^ab, plus real anchor ^real99\n",
        "First ^dup1a\n\nSecond ^dup1a\n",
        "| Col A | Col B |\n| --- | --- |\n| 1 |\n| 2 | 3 | extra |\n",
        "- [ ] Unchecked\n- [X] Uppercase X\n- [x] Lowercase x\n",
        "Not a heading#no-space\n\n# Valid Heading ### \n",
        "1. First\n5. Fifth\n9. Ninth\n",
        "![Wiki embed|Caption](assets/pic.png)\n\nPlain after image.\n",
    ];

    for (idx, sample) in samples.iter().enumerate() {
        let b1 = parse_markdown(sample);
        let s1 = serialize_markdown(&b1);
        let b2 = parse_markdown(&s1);
        let s2 = serialize_markdown(&b2);
        assert_eq!(s2, s1, "round-trip drifted at corpus sample #{idx}");

        // Every semantic block count/type/content stabilizes after first canonical parse
        let canonical1: Vec<(&str, Option<&str>)> = b1
            .iter()
            .map(|b| match b {
                Block::Frontmatter { raw, .. } => ("fm", Some(raw.as_str())),
                Block::RawMarkdown { raw, .. } => ("raw", Some(raw.as_str())),
                Block::Heading { content, .. } => ("h", Some(content.as_str())),
                Block::Paragraph { content, .. } => ("p", Some(content.as_str())),
                Block::BulletList { content, .. } => ("ul", Some(content.as_str())),
                Block::NumberedList { content, .. } => ("ol", Some(content.as_str())),
                Block::Todo { content, .. } => ("todo", Some(content.as_str())),
                Block::Quote { content, .. } => ("q", Some(content.as_str())),
                Block::Divider { .. } => ("hr", None),
                Block::Code { content, .. } => ("code", Some(content.as_str())),
                Block::Math { content, .. } => ("math", Some(content.as_str())),
                Block::Image { src, .. } => ("img", Some(src.as_str())),
                Block::Table { .. } => ("tbl", None),
            })
            .collect();
        let canonical2: Vec<(&str, Option<&str>)> = b2
            .iter()
            .map(|b| match b {
                Block::Frontmatter { raw, .. } => ("fm", Some(raw.as_str())),
                Block::RawMarkdown { raw, .. } => ("raw", Some(raw.as_str())),
                Block::Heading { content, .. } => ("h", Some(content.as_str())),
                Block::Paragraph { content, .. } => ("p", Some(content.as_str())),
                Block::BulletList { content, .. } => ("ul", Some(content.as_str())),
                Block::NumberedList { content, .. } => ("ol", Some(content.as_str())),
                Block::Todo { content, .. } => ("todo", Some(content.as_str())),
                Block::Quote { content, .. } => ("q", Some(content.as_str())),
                Block::Divider { .. } => ("hr", None),
                Block::Code { content, .. } => ("code", Some(content.as_str())),
                Block::Math { content, .. } => ("math", Some(content.as_str())),
                Block::Image { src, .. } => ("img", Some(src.as_str())),
                Block::Table { .. } => ("tbl", None),
            })
            .collect();
        assert_eq!(
            canonical2, canonical1,
            "block AST drifted after first round-trip at corpus sample #{idx}"
        );
    }
}

#[test]
fn numbered_list_with_indented_sub_bullets_preserves_sequence_and_indent() {
    let md = "\
1. First major step
  - Rank 1 detail
  - Rank 2 detail
2. Second major step
  - [ ] Nested sub-task
  - [x] Done sub-task
3. Third major step
";
    let blocks = parse_markdown(md);
    assert_eq!(blocks.len(), 7);
    assert!(matches!(
        &blocks[0],
        Block::NumberedList { indent: None, start: None, content, .. } if content == "First major step"
    ));
    assert!(matches!(
        &blocks[1],
        Block::BulletList { indent: Some(2), content, .. } if content == "Rank 1 detail"
    ));
    assert!(matches!(
        &blocks[3],
        Block::NumberedList { indent: None, start: None, content, .. } if content == "Second major step"
    ));
    assert!(matches!(
        &blocks[4],
        Block::Todo { indent: Some(2), checked: false, content, .. } if content == "Nested sub-task"
    ));
    assert!(matches!(
        &blocks[6],
        Block::NumberedList { indent: None, start: None, content, .. } if content == "Third major step"
    ));

    let serialized = serialize_markdown(&blocks);
    assert_eq!(serialized, md);
    assert_eq!(serialize_markdown(&parse_markdown(&serialized)), md);
}

#[test]
fn golden_lossless_markdown_round_trip_corpus() {
    let md = "\
---
# YAML comment preserved verbatim
title: Lossless Corpus
tags: [rust, markdown, v152]

nested:
  enabled: true
---

# Golden Document ^gold1

## Level 2

### Level 3

#### Level 4

##### Level 5

> [!NOTE]
> Callout line one
> > Nested quote continuation

1. Step one
  - Sub-bullet A
    1. Deeply nested one
    2. Deeply nested two
  - Sub-bullet B
2. Step two
3. Step three

5. Custom start five
6. Six continues cleanly

$$
\\int_0^1 x^2 \\, dx = \\frac{1}{3}
$$

<details>
<summary>Expand raw HTML</summary>
<div>Inner HTML block</div>
</details>

<!-- custom user HTML comment -->

| Col A | Col B |
| :--- | ---: |
| a \\| b | `code` |

````md
```inner
nested fence
```
````

Paragraph with footnote[^fn1] and reference [Guide][ref-guide]. ^parfn

[^fn1]: Footnote text line 1
  Indented footnote continuation line 2

[ref-guide]: https://example.com/guide \"Reference Guide\"
";
    let b1 = parse_markdown(md);
    assert!(
        matches!(&b1[0], Block::Frontmatter { raw, .. } if raw.contains("# YAML comment preserved verbatim"))
    );
    assert!(b1.iter().any(|b| matches!(
        b,
        Block::Math {
            inline_delim: false,
            ..
        }
    )));
    let s1 = serialize_markdown(&b1);
    assert_eq!(s1, md);
    let b2 = parse_markdown(&s1);
    assert_eq!(serialize_markdown(&b2), md);
}

#[test]
fn math_blocks_h1_to_h5_and_currency_round_trip_losslessly() {
    let md = "\
# Heading 1

## Heading 2

### Heading 3

#### Heading 4

##### Heading 5

$$ E = mc^2 $$ ^eq11

<!-- style:color=blue -->
$$
\\nabla \\cdot \\mathbf{E} = \\frac{\\rho}{\\varepsilon_0}
$$
^eq22

1. Derive identity:
  $$
  a^2 + b^2 = c^2
  $$
2. Continue list cleanly.

Prices stay plain text: $5 and $10, $100-$200, \\$50.
";
    let blocks = parse_markdown(md);
    assert!(matches!(blocks[0], Block::Heading { level: 1, .. }));
    assert!(matches!(blocks[1], Block::Heading { level: 2, .. }));
    assert!(matches!(blocks[2], Block::Heading { level: 3, .. }));
    assert!(matches!(blocks[3], Block::Heading { level: 4, .. }));
    assert!(matches!(blocks[4], Block::Heading { level: 5, .. }));
    assert!(matches!(
        &blocks[5],
        Block::Math {
            inline_delim: true,
            block_id: Some(bid),
            content,
            ..
        } if bid == "eq11" && content == "E = mc^2"
    ));
    assert!(matches!(
        &blocks[6],
        Block::Math {
            inline_delim: false,
            block_id: Some(bid),
            color: Some(c),
            ..
        } if bid == "eq22" && c == "blue"
    ));
    assert!(matches!(
        &blocks[8],
        Block::Math {
            indent: Some(2),
            inline_delim: false,
            ..
        }
    ));
    assert!(matches!(
        &blocks[10],
        Block::Paragraph { content, .. } if content.contains("$5 and $10")
    ));

    let serialized = serialize_markdown(&blocks);
    let reparsed = parse_markdown(&serialized);
    assert_eq!(serialize_markdown(&reparsed), serialized);
}

#[test]
fn bug1_pasted_document_round_trips_and_skips_mermaid_wikilinks() {
    let md = "\
Based on the vault's structure and documentation, the **rust-loader** workspace centers around a single, cohesive Rust-based ETL/EL engine (apps/engine). Its toolsets and how they connect are organized as follows:

---

### *1. The Toolsets / Modules of the Vault*

The vault documents several distinct functional toolsets that make up the engine and its configurations:

* *CLI Entrypoint & Pipeline Orchestration* (apps/engine/src/main.md, [[apps/engine/src/load_pipeline|load_pipeline]]):
  * Handles command-line execution, argument parsing, and orchestrating the end-to-end data loading pipeline.
* *Metadata & Environment Configuration* (apps/config/metadata/rdbms/, [[apps/engine/src/load_rdbms_env|load_rdbms_env]]):
  * Manages environment variables and connection metadata for both source (MariaDB) and target (PostgreSQL) databases.
* *Upsert / Writers (Loaders)* ([[apps/engine/src/insert_update|insert_update]], [[apps/engine/src/insert_update/postgres|insert_update/postgres]]):
  * Executes high-performance INSERT ... ON CONFLICT (upsert) writing routines into the PostgreSQL data warehouse.

---

### *2. How It All Connects*

The components interact sequentially to form an extract-and-load pipeline:

```mermaid
graph TD
    Main[[apps/engine/src/main.md]] --> Pipeline[[apps/engine/src/load_pipeline.md]]
    Pipeline --> Env[[apps/engine/src/load_rdbms_env.md]]
    Env --> MetaMaria[[apps/config/metadata/rdbms/mariadb.md]]
    Env --> MetaPg[[apps/config/metadata/rdbms/postgres.md]]
```

1. *Initialization:* [[apps/engine/src/main.md|main]] triggers [[apps/engine/src/load_pipeline|load_pipeline]], which loads configuration settings via [[apps/engine/src/load_rdbms_env|load_rdbms_env]].
2. *Loading:* The batched records are handed off to [[apps/engine/src/insert_update|insert_update]].
3. *Routing:* Target dialect writers route to [[apps/engine/src/insert_update/postgres|insert_update/postgres]].
4. *Config:* Source metadata lives under [[apps/config/metadata/rdbms/mariadb|mariadb]].
";

    let blocks = parse_markdown(md);
    assert!(matches!(&blocks[0], Block::Paragraph { .. }));
    assert!(matches!(&blocks[1], Block::Divider { .. }));
    assert!(matches!(
        &blocks[2],
        Block::Heading { level: 3, content, .. } if content == "*1. The Toolsets / Modules of the Vault*"
    ));
    assert!(blocks.iter().any(|b| matches!(
        b,
        Block::BulletList {
            indent: Some(2),
            ..
        }
    )));
    assert!(blocks.iter().any(|b| matches!(
        b,
        Block::Code { language, content, .. }
            if language == "mermaid" && content.contains("Main[[apps/engine/src/main.md]]")
    )));
    let numbered_count = blocks
        .iter()
        .filter(|b| matches!(b, Block::NumberedList { .. }))
        .count();
    assert_eq!(numbered_count, 4);

    let serialized = serialize_markdown(&blocks);
    let reparsed = parse_markdown(&serialized);
    assert_eq!(serialize_markdown(&reparsed), serialized);

    let links = extract_links(&serialized);
    let targets: Vec<&str> = links.iter().map(|l| l.target.as_str()).collect();
    assert!(targets.contains(&"apps/engine/src/load_pipeline"));
    assert!(targets.contains(&"apps/engine/src/insert_update/postgres"));
    assert!(!targets.contains(&"apps/config/metadata/rdbms/postgres.md"));
}

#[test]
#[ignore]
fn f4_vault_and_10mib_note_one_block_edit_changes_only_that_block() {
    use std::path::Path;

    fn collect_md(dir: &Path, out: &mut Vec<std::path::PathBuf>) {
        let Ok(rd) = std::fs::read_dir(dir) else {
            return;
        };
        for entry in rd.flatten() {
            let p = entry.path();
            if p.is_dir() {
                if !entry.file_name().to_string_lossy().starts_with('.') {
                    collect_md(&p, out);
                }
            } else if p.extension().is_some_and(|e| e.eq_ignore_ascii_case("md")) {
                out.push(p);
            }
        }
    }

    fn verify_single_block_edit(path: &Path) -> Result<(), String> {
        let orig = std::fs::read_to_string(path).map_err(|e| format!("read failed: {e}"))?;
        let mut blocks = parse_markdown(&orig);
        let untouched = patch_markdown(&orig, &blocks);
        if untouched != orig {
            return Err(format!(
                "round-trip without edit differed (len {} vs {})",
                orig.len(),
                untouched.len()
            ));
        }
        // Pick the first non-empty paragraph that appears only once in the file so we can locate its exact edit.
        let mut target_idx = None;
        for (i, b) in blocks.iter().enumerate() {
            if let Block::Paragraph { content, .. } = b {
                let c = content.trim();
                if c.len() >= 12 && !c.contains('\n') && orig.matches(c).count() == 1 {
                    target_idx = Some((i, c.to_string()));
                    break;
                }
            }
        }
        let Some((idx, needle)) = target_idx else {
            return Ok(());
        };
        let marker = " F4EDIT12345";
        if let Block::Paragraph { content, .. } = &mut blocks[idx] {
            content.push_str(marker);
        }
        let patched = patch_markdown(&orig, &blocks);
        let expected = orig.replacen(&needle, &format!("{needle}{marker}"), 1);
        if patched != expected {
            return Err(format!(
                "unexpected bytes changed outside edited block (len {} vs {})",
                patched.len(),
                expected.len()
            ));
        }
        Ok(())
    }

    let big_path =
        Path::new(r"C:\Users\Krist\development-folder\h2h-test\run1\big-original\big-10240-KiB.md");
    assert!(big_path.is_file(), "big-10240-KiB.md not found");
    let t0 = std::time::Instant::now();
    verify_single_block_edit(big_path).expect("10 MiB note failed F4 byte check");
    println!("F4 10 MiB note PASS in {} ms", t0.elapsed().as_millis());

    let wiki_root = Path::new(r"C:\Users\Krist\development-folder\h2h-test\run1\wiki-skillweaver");
    assert!(wiki_root.is_dir(), "wiki-skillweaver not found");
    let mut files = Vec::new();
    collect_md(wiki_root, &mut files);
    let mut failures = Vec::new();
    for f in &files {
        if let Err(err) = verify_single_block_edit(f) {
            failures.push(format!("{}: {err}", f.display()));
            if failures.len() >= 10 {
                break;
            }
        }
    }
    println!(
        "F4 wiki vault: {} files checked, {} with unintended byte changes",
        files.len(),
        failures.len()
    );
    assert!(failures.is_empty(), "F4 failures:\n{}", failures.join("\n"));
}
