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

import assert from "node:assert/strict";
import test from "node:test";
import {
  STATIC_SYSTEM_PROMPT,
  buildContextPayload,
  formatRuntimeProviderInfo,
  isEditIntentPrompt,
} from "../../ui/ai/context.js";

test("STATIC_SYSTEM_PROMPT is compact, keeps citation rule, and contains zero em-dashes", () => {
  assert.ok(
    STATIC_SYSTEM_PROMPT.length <= 3200,
    `expected prompt <= 3200 chars, got ${STATIC_SYSTEM_PROMPT.length}`
  );
  assert.ok(STATIC_SYSTEM_PROMPT.includes("[[relative/path|Title]]"));
  assert.ok(STATIC_SYSTEM_PROMPT.includes("verbatim"));
  assert.ok(STATIC_SYSTEM_PROMPT.includes("without wrapping them in inline code backticks"));
  assert.ok(STATIC_SYSTEM_PROMPT.includes("/properties"));
  assert.ok(STATIC_SYSTEM_PROMPT.includes('Main["path/to/file.md"]'));
  assert.ok(STATIC_SYSTEM_PROMPT.includes("General Knowledge Fallback"));
  assert.ok(STATIC_SYSTEM_PROMPT.includes("<web_result>"));
  assert.ok(!STATIC_SYSTEM_PROMPT.includes(String.fromCharCode(0x2014)));
});

test("useVaultTools skips eager searchFolder and full active-note body when unselected", async () => {
  const invokeCalls = [];
  const invoke = async (cmd, args) => {
    invokeCalls.push({ cmd, args });
    if (cmd === "search_vault") {
      return [{ rel_path: "other.md", excerpt: "Unrelated excerpt" }];
    }
    return null;
  };

  const ctx = {
    vaultName: "simplewiki",
    currentFile: "H/Hero.md",
    pages: [{ rel_path: "H/Hero.md" }, { rel_path: "S/Science.md" }],
    blocks: [{ id: "b-1", type: "paragraph", content: "Large body content that should be omitted." }],
  };

  const res = await buildContextPayload({
    ctx,
    userPrompt: "Find paths between Science and Water",
    provider: "openai",
    includeCurrentPage: true,
    searchFolder: true,
    useVaultTools: true,
    liveSelectedBlocks: [],
    pinnedAttachments: [],
    invoke,
  });

  assert.equal(invokeCalls.filter((c) => c.cmd === "search_vault").length, 0);
  assert.ok(res.stableContext.includes("Active open note: H/Hero.md"));
  assert.ok(!res.stableContext.includes("Large body content that should be omitted."));
  assert.deepEqual(res.contextPaths, []);
});

test("useVaultTools still injects active note when explicitly mentioned or blocks highlighted", async () => {
  const invoke = async () => null;
  const ctx = {
    vaultName: "simplewiki",
    currentFile: "H/Hero.md",
    pages: [{ rel_path: "H/Hero.md" }],
    blocks: [{ id: "b-1", type: "paragraph", content: "Important open note paragraph." }],
  };

  const mentioned = await buildContextPayload({
    ctx,
    userPrompt: "Summarize @@Current page",
    provider: "openai",
    includeCurrentPage: true,
    searchFolder: true,
    useVaultTools: true,
    liveSelectedBlocks: [],
    pinnedAttachments: [],
    invoke,
  });
  assert.ok(mentioned.stableContext.includes("Important open note paragraph."));
  assert.deepEqual(mentioned.contextPaths, ["H/Hero.md"]);

  const highlighted = await buildContextPayload({
    ctx,
    userPrompt: "Explain this",
    provider: "openai",
    includeCurrentPage: true,
    searchFolder: true,
    useVaultTools: true,
    liveSelectedBlocks: [{ id: "b-1", type: "paragraph", content: "Highlighted snippet." }],
    pinnedAttachments: [],
    invoke,
  });
  assert.ok(highlighted.stableContext.includes("Important open note paragraph."));
  assert.ok(highlighted.dynamicContext.includes("PRIMARY FOCUS"));
});

test("useVaultTools false preserves eager searchFolder and full current-page body", async () => {
  const invokeCalls = [];
  const invoke = async (cmd, args) => {
    invokeCalls.push({ cmd, args });
    if (cmd === "search_vault") {
      return [{ rel_path: "other.md", excerpt: "Matched excerpt" }];
    }
    return null;
  };
  const ctx = {
    vaultName: "notes",
    currentFile: "hero.md",
    pages: [{ rel_path: "hero.md" }, { rel_path: "other.md" }],
    blocks: [{ id: "b-1", type: "paragraph", content: "Full hero body." }],
  };
  const res = await buildContextPayload({
    ctx,
    userPrompt: "What does other say?",
    provider: "openai",
    includeCurrentPage: true,
    searchFolder: true,
    useVaultTools: false,
    liveSelectedBlocks: [],
    pinnedAttachments: [],
    invoke,
  });
  assert.equal(invokeCalls.filter((c) => c.cmd === "search_vault").length, 1);
  assert.ok(res.stableContext.includes("Full hero body."));
  assert.ok(res.dynamicContext.includes("Matched excerpt"));
});

test("edit prompts use read_open_note and propose_edits under useVaultTools without English keyword gating", async () => {
  const invoke = async () => null;
  const ctx = {
    vaultName: "notes",
    currentFile: "v1.6.0.md",
    pages: [{ rel_path: "v1.6.0.md" }],
    blocks: [{ id: "b-3", type: "paragraph", content: "Raw draft text." }],
  };

  assert.equal(isEditIntentPrompt("make this note more cohesive and professional"), true);
  assert.equal(isEditIntentPrompt("polish and tighten this"), true);
  assert.equal(isEditIntentPrompt("what does this note say?"), false);

  const withTools = await buildContextPayload({
    ctx,
    userPrompt: "Corrige la tercera línea",
    provider: "openai",
    includeCurrentPage: true,
    searchFolder: true,
    useVaultTools: true,
    liveSelectedBlocks: [],
    pinnedAttachments: [],
    invoke,
  });

  assert.ok(withTools.stableContext.includes("call read_open_note"));
  assert.ok(withTools.stableContext.includes("call propose_edits"));
  assert.ok(!withTools.stableContext.includes("[b-3] TEXT (1): Raw draft text."));
  assert.deepEqual(withTools.contextPaths, []);

  const withoutTools = await buildContextPayload({
    ctx,
    userPrompt: "Corrige la tercera línea",
    provider: "openai",
    includeCurrentPage: true,
    searchFolder: false,
    useVaultTools: false,
    liveSelectedBlocks: [],
    pinnedAttachments: [],
    invoke,
  });

  assert.ok(withoutTools.stableContext.includes("[b-3] TEXT (1): Raw draft text."));
  assert.ok(withoutTools.dynamicContext.includes("Block edit schema"));
  assert.deepEqual(withoutTools.contextPaths, ["v1.6.0.md"]);
});

test("useWebSearch injects Vault vs Web routing guidance only when enabled", async () => {
  const invoke = async () => null;
  const ctx = {
    vaultName: "notes",
    currentFile: "hero.md",
    pages: [{ rel_path: "hero.md" }],
    blocks: [{ id: "b-1", type: "paragraph", content: "Private project notes." }],
  };

  const off = await buildContextPayload({
    ctx,
    userPrompt: "Hello",
    provider: "openai",
    includeCurrentPage: false,
    searchFolder: false,
    useVaultTools: true,
    useWebSearch: false,
    liveSelectedBlocks: [],
    pinnedAttachments: [],
    invoke,
  });
  assert.ok(!off.stableContext.includes("Web Search is enabled"));

  const both = await buildContextPayload({
    ctx,
    userPrompt: "Latest Tauri release?",
    provider: "openai",
    includeCurrentPage: false,
    searchFolder: false,
    useVaultTools: true,
    useWebSearch: true,
    liveSelectedBlocks: [],
    pinnedAttachments: [],
    invoke,
  });
  assert.ok(both.stableContext.includes("Web Search is enabled alongside Vault Tools"));

  const webOnly = await buildContextPayload({
    ctx: { vaultName: "", currentFile: null, pages: [], blocks: [] },
    userPrompt: "Latest Tauri release?",
    provider: "openai",
    includeCurrentPage: false,
    searchFolder: false,
    useVaultTools: false,
    useWebSearch: true,
    liveSelectedBlocks: [],
    pinnedAttachments: [],
    invoke,
  });
  assert.ok(webOnly.stableContext.includes("Use web_search and fetch_url"));
});

test("formatRuntimeProviderInfo and buildContextPayload inject active LLM provider and model", async () => {
  const line = formatRuntimeProviderInfo("gemini", "gemini-2.5-flash");
  assert.ok(line.includes("Google Gemini"));
  assert.ok(line.includes("provider: gemini"));
  assert.ok(line.includes("model: gemini-2.5-flash"));
  assert.equal(formatRuntimeProviderInfo("", ""), "");

  const res = await buildContextPayload({
    ctx: { vaultName: "", currentFile: null, pages: [], blocks: [] },
    userPrompt: "What model are you?",
    provider: "gemini",
    model: "gemini-2.5-flash",
    includeCurrentPage: false,
    searchFolder: false,
    useVaultTools: false,
    liveSelectedBlocks: [],
    pinnedAttachments: [],
    invoke: async () => null,
  });
  assert.equal(res.systemPrompt, STATIC_SYSTEM_PROMPT);
  assert.ok(res.systemPrompt.length <= 3200);
  assert.ok(res.stableContext.includes("Active LLM runtime: Google Gemini (provider: gemini, model: gemini-2.5-flash)."));
});
