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

//! Zero-dependency JSON-RPC 2.0 Model Context Protocol (MCP) stdio server.

mod protocol;
mod schema;
mod tools;

/// Maximum accepted byte length for a single incoming JSON-RPC request line (2 MiB).
pub const MAX_JSONRPC_LINE_BYTES: usize = 2 * 1024 * 1024;

/// Runtime options for the Skillweaver stdio MCP server.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct McpOptions {
    pub read_only: bool,
}

impl Default for McpOptions {
    fn default() -> Self {
        Self { read_only: true }
    }
}

pub use protocol::{
    handle_jsonrpc_line, handle_jsonrpc_line_with_options, run_stdio, run_stdio_with_options,
};
pub use schema::read_only_tool_definitions;
pub use tools::{execute_read_only_tool, MAX_TOOL_RESULT_BYTES};

#[cfg(test)]
mod tests;
