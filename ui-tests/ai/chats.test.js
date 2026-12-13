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

import test from "node:test";
import assert from "node:assert/strict";

import { getCrossVaultChatInfo, normalizeVaultPath, pickStartupChatForVault, sameVaultPath } from "../../ui/ai/chats.js";
import { syncActiveProfileFields } from "../../ui/ai/models.js";

test("normalizeVaultPath normalizes slashes, trailing slashes, extended prefixes, whitespace, and case", () => {
  assert.equal(
    normalizeVaultPath("  C:\\Users\\Krist\\Vault\\  "),
    "c:/users/krist/vault"
  );
  assert.equal(normalizeVaultPath("\\\\?\\C:\\Users\\Krist\\Vault\\"), "c:/users/krist/vault");
  assert.equal(normalizeVaultPath("//?/C:/Users/Krist/Vault/"), "c:/users/krist/vault");
  assert.equal(normalizeVaultPath("\\\\?\\UNC\\server\\share\\Vault\\"), "//server/share/vault");
  assert.equal(normalizeVaultPath("D:/Notes///"), "d:/notes");
  assert.equal(normalizeVaultPath(null), "");
  assert.equal(normalizeVaultPath(""), "");
});

test("sameVaultPath isolates distinct vaults and matches equivalent Windows paths", () => {
  assert.equal(
    sameVaultPath("C:\\Vaults\\Skillweaver-MD\\", "c:/vaults/skillweaver-md"),
    true
  );
  assert.equal(
    sameVaultPath("C:\\Vaults\\simplewiki-vault", "C:\\Vaults\\skillweaver-md"),
    false
  );
  assert.equal(sameVaultPath("", ""), false);
  assert.equal(sameVaultPath("C:\\Vaults\\A", ""), false);
});

test("pickStartupChatForVault restores lastChatId or most recently updated chat in the same vault", () => {
  const chats = [
    {
      id: "chat-other",
      vault_path: "C:\\Vaults\\simplewiki-vault",
      pinned: true,
      created_at: 100,
      updated_at: 9999,
    },
    {
      id: "chat-pinned-old",
      vault_path: "C:\\Vaults\\skillweaver-md",
      pinned: true,
      created_at: 10,
      updated_at: 100,
    },
    {
      id: "chat-recent",
      vault_path: "//?/C:/Vaults/skillweaver-md/",
      pinned: false,
      created_at: 20,
      updated_at: 500,
    },
  ];

  assert.equal(pickStartupChatForVault(chats, "C:\\Vaults\\skillweaver-md")?.id, "chat-recent");
  assert.equal(
    pickStartupChatForVault(chats, "C:\\Vaults\\skillweaver-md", "chat-pinned-old")?.id,
    "chat-pinned-old"
  );
  assert.equal(
    pickStartupChatForVault(chats, "C:\\Vaults\\skillweaver-md", "chat-other")?.id,
    "chat-recent"
  );
  assert.equal(pickStartupChatForVault(chats, "C:\\Vaults\\missing-vault"), null);
  assert.equal(pickStartupChatForVault([], "C:\\Vaults\\skillweaver-md"), null);
});

test("QA-10: getCrossVaultChatInfo detects cross-vault chats and ignores equivalent vault paths", () => {
  assert.equal(
    getCrossVaultChatInfo("C:\\Vaults\\Alpha\\", "Alpha", "c:/vaults/alpha", "Alpha"),
    null
  );
  assert.equal(getCrossVaultChatInfo("", "", "C:\\Vaults\\Beta", "Beta"), null);

  const info = getCrossVaultChatInfo(
    "C:\\Vaults\\Alpha",
    "Alpha",
    "C:\\Vaults\\Beta",
    "Beta"
  );
  assert.deepEqual(info, {
    isForeign: true,
    ownerPath: "C:\\Vaults\\Alpha",
    ownerName: "Alpha",
    currentPath: "C:\\Vaults\\Beta",
    currentName: "Beta",
  });

  const fallbackName = getCrossVaultChatInfo("C:\\Work\\Notes-A", "", "C:\\Work\\Notes-B", "");
  assert.equal(fallbackName.ownerName, "notes-a");
  assert.equal(fallbackName.currentName, "notes-b");
});

test("syncActiveProfileFields preserves web_search settings when profiles list is empty", () => {
  const synced = syncActiveProfileFields({
    profiles: [],
    web_search_provider: "tavily",
    web_search_api_key: "tvly-secret",
    web_search_base_url: "http://localhost:8888",
  });
  assert.equal(synced.provider, "openai");
  assert.deepEqual(synced.profiles, []);
  assert.equal(synced.web_search_provider, "tavily");
  assert.equal(synced.web_search_api_key, "tvly-secret");
  assert.equal(synced.web_search_base_url, "http://localhost:8888");
});
