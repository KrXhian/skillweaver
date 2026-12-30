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
import { QuickSwitcher } from "../ui/links.js";

function makeSwitcher({ pages = [], searchContentRemote = null, onSelect = () => {} }) {
  const backdropListeners = new Map();
  const inputListeners = new Map();
  const backdropEl = {
    hidden: true,
    addEventListener(type, fn) { backdropListeners.set(type, fn); },
  };
  const inputEl = {
    value: "",
    focus() {},
    addEventListener(type, fn) { inputListeners.set(type, fn); },
  };
  const listEl = {
    innerHTML: "",
    querySelectorAll() { return []; },
  };
  const qs = new QuickSwitcher(backdropEl, inputEl, listEl, {
    getPages: () => pages,
    searchContentRemote,
    onSelect,
  });
  return {
    qs,
    inputEl,
    listEl,
    fireInput(val) {
      inputEl.value = val;
      inputListeners.get("input")?.();
    },
    fireKey(key) {
      inputListeners.get("keydown")?.({ key, preventDefault() {} });
    },
  };
}

test("F19: QuickSwitcher hides 'root' and keeps real folder names", () => {
  const { qs, listEl } = makeSwitcher({
    pages: [
      { rel_path: "Alpha.md", title: "Alpha", folder: "" },
      { rel_path: "sub/Beta.md", title: "Beta", folder: "sub" },
    ],
  });
  qs.open();
  assert.ok(!listEl.innerHTML.includes(">root<"));
  assert.ok(listEl.innerHTML.includes(">sub<"));
});

test("F19: content matches arrive asynchronously without shifting selected name match", async () => {
  const selected = [];
  const { qs, listEl, fireInput, fireKey } = makeSwitcher({
    pages: [
      { rel_path: "Boxes.md", title: "Boxes", folder: "" },
      { rel_path: "Other.md", title: "Other", folder: "" },
    ],
    searchContentRemote: async (q) => {
      assert.equal(q, "box");
      return [
        { rel_path: "Boxes.md", excerpt: "Boxes note" },
        { rel_path: "Todo.md", excerpt: "Buy boxes on Friday" },
      ];
    },
    onSelect: (relPath, opts) => selected.push({ relPath, opts }),
  });

  qs.open();
  fireInput("box");
  assert.equal(qs.selectedIndex, 0);
  assert.equal(qs.filtered[0].rel_path, "Boxes.md");

  await new Promise((r) => setTimeout(r, 150));

  assert.equal(qs.selectedIndex, 0);
  assert.equal(qs.filtered.length, 2);
  assert.equal(qs.filtered[0].kind, "name");
  assert.equal(qs.filtered[1].kind, "content");
  assert.equal(qs.filtered[1].rel_path, "Todo.md");
  assert.ok(listEl.innerHTML.includes("Matches inside notes"));
  assert.ok(listEl.innerHTML.includes("<mark>box</mark>es"));

  // Selecting content match passes query + isContentMatch
  fireKey("ArrowDown");
  fireKey("Enter");
  assert.equal(selected.length, 1);
  assert.equal(selected[0].relPath, "Todo.md");
  assert.equal(selected[0].opts.isContentMatch, true);
  assert.equal(selected[0].opts.query, "box");
});
