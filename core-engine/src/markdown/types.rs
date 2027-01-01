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

fn is_false(v: &bool) -> bool {
    !*v
}

/// A single editable block inside a Skillweaver markdown document.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Block {
    Frontmatter {
        id: String,
        raw: String,
    },
    RawMarkdown {
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        block_id: Option<String>,
        raw: String,
    },
    Heading {
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        block_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        source_md: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        color: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        bg: Option<String>,
        level: u8,
        content: String,
    },
    Paragraph {
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        block_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        source_md: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        indent: Option<u8>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        outdent: Option<u8>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        color: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        bg: Option<String>,
        content: String,
    },
    BulletList {
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        block_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        source_md: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        indent: Option<u8>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        outdent: Option<u8>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        color: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        bg: Option<String>,
        content: String,
    },
    NumberedList {
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        block_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        source_md: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        indent: Option<u8>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        start: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        outdent: Option<u8>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        color: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        bg: Option<String>,
        content: String,
    },
    Todo {
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        block_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        source_md: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        indent: Option<u8>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        outdent: Option<u8>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        color: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        bg: Option<String>,
        checked: bool,
        content: String,
    },
    Quote {
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        block_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        source_md: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        indent: Option<u8>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        outdent: Option<u8>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        color: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        bg: Option<String>,
        content: String,
    },
    Divider {
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        block_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        source_md: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        outdent: Option<u8>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        color: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        bg: Option<String>,
    },
    Code {
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        block_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        source_md: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        indent: Option<u8>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        outdent: Option<u8>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        color: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        bg: Option<String>,
        language: String,
        content: String,
    },
    Math {
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        block_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        source_md: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        indent: Option<u8>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        outdent: Option<u8>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        color: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        bg: Option<String>,
        #[serde(default, skip_serializing_if = "is_false")]
        inline_delim: bool,
        content: String,
    },
    Image {
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        block_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        source_md: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        indent: Option<u8>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        outdent: Option<u8>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        color: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        bg: Option<String>,
        src: String,
        alt: String,
    },
    Table {
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        block_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        source_md: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        outdent: Option<u8>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        color: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        bg: Option<String>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        alignments: Vec<String>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        col_widths: Vec<u16>,
        rows: Vec<Vec<String>>,
    },
}

impl Block {
    pub(crate) fn source_md(&self) -> Option<&str> {
        match self {
            Block::Frontmatter { .. } | Block::RawMarkdown { .. } => None,
            Block::Heading { source_md, .. }
            | Block::Paragraph { source_md, .. }
            | Block::BulletList { source_md, .. }
            | Block::NumberedList { source_md, .. }
            | Block::Todo { source_md, .. }
            | Block::Quote { source_md, .. }
            | Block::Divider { source_md, .. }
            | Block::Code { source_md, .. }
            | Block::Math { source_md, .. }
            | Block::Image { source_md, .. }
            | Block::Table { source_md, .. } => source_md.as_deref(),
        }
    }

    pub(crate) fn set_source_md(&mut self, raw: Option<String>) {
        match self {
            Block::Frontmatter { .. } | Block::RawMarkdown { .. } => {}
            Block::Heading { source_md, .. }
            | Block::Paragraph { source_md, .. }
            | Block::BulletList { source_md, .. }
            | Block::NumberedList { source_md, .. }
            | Block::Todo { source_md, .. }
            | Block::Quote { source_md, .. }
            | Block::Divider { source_md, .. }
            | Block::Code { source_md, .. }
            | Block::Math { source_md, .. }
            | Block::Image { source_md, .. }
            | Block::Table { source_md, .. } => {
                *source_md = raw;
            }
        }
    }
}

/// A link extracted from a markdown file outside of code blocks/spans.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExtractedLink {
    pub target: String,
    pub label: Option<String>,
}

/// Controls whether bare `[[Page]]` wikilinks matching only the basename are rewritten.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BasenameMatch {
    UniqueOnly,
    IgnoreAmbiguous,
}

/// Outcome of rewriting `[[wikilinks]]` inside a Markdown document.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RewriteResult {
    pub markdown: String,
    pub changed: bool,
}
