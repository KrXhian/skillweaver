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

import { normalizeVaultPath, pickStartupChatForVault, sameVaultPath } from "./chats.js";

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
