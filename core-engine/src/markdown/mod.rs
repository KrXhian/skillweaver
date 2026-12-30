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

//! Structured block Markdown parser, serializer, GFM table handler, and wikilink utilities.

mod links;
mod parser;
mod patch;
mod serializer;
mod table;
mod types;

pub use links::{extract_link_targets, extract_links, extract_snippet, rewrite_wikilinks};
pub use parser::parse_markdown;
pub(crate) use parser::strip_trailing_block_id;
pub use patch::patch_markdown;
pub use serializer::serialize_markdown;
pub use types::{BasenameMatch, Block, ExtractedLink, RewriteResult};

#[cfg(test)]
mod tests;
