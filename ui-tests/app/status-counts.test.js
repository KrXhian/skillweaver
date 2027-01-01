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
import { createStatusHandlers, formatStatusCounts } from "../../ui/app/status.js";

test("Item 15: formatStatusCounts singularizes word, char, and token counts", () => {
  assert.deepEqual(
    formatStatusCounts({ words: 0, chars: 0, tokens: 0, blockCount: 0 }),
    {
      words: "0 words",
      chars: "0 chars",
      tokens: "~0 tokens",
      tokensTitle: "Estimated LLM input tokens (~0 across 0 blocks)",
    }
  );
  assert.deepEqual(
    formatStatusCounts({ words: 1, chars: 1, tokens: 1, blockCount: 1 }),
    {
      words: "1 word",
      chars: "1 char",
      tokens: "~1 token",
      tokensTitle: "Estimated LLM input tokens (~1 across 1 block)",
    }
  );
  assert.deepEqual(
    formatStatusCounts({ words: 2, chars: 6, tokens: 2, blockCount: 2 }),
    {
      words: "2 words",
      chars: "6 chars",
      tokens: "~2 tokens",
      tokensTitle: "Estimated LLM input tokens (~2 across 2 blocks)",
    }
  );
  // With selection: noun agrees with the total count.
  assert.deepEqual(
    formatStatusCounts(
      { words: 5, chars: 20, tokens: 4 },
      { words: 1, chars: 1, tokens: 1 }
    ),
    {
      words: "1 / 5 words",
      chars: "1 / 20 chars",
      tokens: "~1 / ~4 tokens",
      tokensTitle: "Selected ~1 token · Full note ~4 tokens",
    }
  );
  assert.deepEqual(
    formatStatusCounts(
      { words: 1, chars: 1, tokens: 1 },
      { words: 1, chars: 1, tokens: 1 }
    ),
    {
      words: "1 / 1 word",
      chars: "1 / 1 char",
      tokens: "~1 / ~1 token",
      tokensTitle: "Selected ~1 token · Full note ~1 token",
    }
  );
});

test("Item 15: createStatusHandlers renders singular labels for 1 word/char/token", () => {
  const statusWords = { textContent: "", hidden: true };
  const statusChars = { textContent: "", hidden: true };
  const statusTokens = { textContent: "", hidden: true, title: "" };
  const statusSelectionBadge = { textContent: "", hidden: true };
  const statusReadtime = { textContent: "", hidden: true };

  const status = createStatusHandlers({
    el: {
      statusWords,
      statusChars,
      statusTokens,
      statusSelectionBadge,
      statusReadtime,
    },
    state: {
      currentFile: "one.md",
      rawMode: true,
      docMetricsDirty: true,
      cachedDocMetrics: null,
      prefs: { show_token_count: true },
    },
    rawEditor: { getValue: () => "a", getSelectedText: () => "" },
    editor: { getBlocksReadOnly: () => [] },
    isGraphFullscreen: () => false,
  });

  status.updateStatusBarMetrics();
  assert.equal(statusWords.textContent, "1 word");
  assert.equal(statusChars.textContent, "1 char");
  assert.equal(statusTokens.textContent, "~1 token");
});
