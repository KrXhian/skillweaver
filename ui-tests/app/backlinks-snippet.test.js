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
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { createStatusHandlers, formatBacklinkSnippet } from "../../ui/app/status.js";

const ROOT = path.resolve(import.meta.dirname, "../..");

test("Backlinks snippet: strips Markdown markers, converts links and images, keeps readable text", () => {
  assert.equal(formatBacklinkSnippet("See [[Target|Nice Label]] here"), "See Nice Label here");
  assert.equal(formatBacklinkSnippet("See [[Target]] here"), "See Target here");
  assert.equal(formatBacklinkSnippet("Jump to [[Target#Heading]]"), "Jump to Target#Heading");
  assert.equal(formatBacklinkSnippet("Ref [[Target^abc123]]"), "Ref Target^abc123");
  assert.equal(formatBacklinkSnippet("Visit [Docs](https://example.com/a)"), "Visit Docs");

  assert.equal(formatBacklinkSnippet("![[folder/img.png]]"), "img.png");
  assert.equal(formatBacklinkSnippet("![[folder/img.png|300]]"), "img.png");
  assert.equal(formatBacklinkSnippet("![[folder/img.png|Caption]]"), "Caption");
  assert.equal(formatBacklinkSnippet("![Alt text](folder/img.png)"), "Alt text");
  assert.equal(formatBacklinkSnippet("![](folder/img.png)"), "img.png");

  assert.equal(
    formatBacklinkSnippet("Use **bold**, *italic*, ==hi==, ~~del~~, `code`, $x^2$"),
    "Use bold, italic, hi, del, code, x^2"
  );
  assert.equal(
    formatBacklinkSnippet('<span data-color="red" data-bg="yellow">colored</span> text'),
    "colored text"
  );

  assert.equal(formatBacklinkSnippet("- [x] Done with [[Target]]"), "Done with Target");
  assert.equal(formatBacklinkSnippet("- [ ] Todo [[Target]]"), "Todo Target");
  assert.equal(formatBacklinkSnippet("> - Quoted bullet [[Target]]"), "Quoted bullet Target");
  assert.equal(formatBacklinkSnippet("1. First [[Target]]"), "First Target");
  assert.equal(formatBacklinkSnippet("* Star [[Target]]"), "Star Target");
  assert.equal(formatBacklinkSnippet("| Cell A | [[Target]] |"), "Cell A Target");
  assert.equal(formatBacklinkSnippet("Heading line ^blk123"), "Heading line");
  assert.equal(formatBacklinkSnippet("Price is $100 and my_var = 2 * 3"), "Price is $100 and my_var = 2 * 3");
});

test("Backlinks snippet: cleans truncated Markdown markers cleanly", () => {
  assert.equal(formatBacklinkSnippet("**bold…"), "bold…");
  assert.equal(formatBacklinkSnippet("*italic…"), "italic…");
  assert.equal(formatBacklinkSnippet("==hi…"), "hi…");
  assert.equal(formatBacklinkSnippet("~~del…"), "del…");
  assert.equal(formatBacklinkSnippet("`code…"), "code…");
  assert.equal(formatBacklinkSnippet("[[Target|Lab…"), "Lab…");
  assert.equal(formatBacklinkSnippet("[[Target…"), "Target…");
  assert.equal(formatBacklinkSnippet("[Label](https://ex…"), "Label…");
  assert.equal(formatBacklinkSnippet("![[pic.png|cap…"), "cap…");
  assert.equal(formatBacklinkSnippet("![[pic.png|300…"), "pic.png…");
  assert.equal(formatBacklinkSnippet('<span data-color="red">hi…'), "hi…");
  assert.equal(formatBacklinkSnippet("See [[Target]] <!-- cut"), "See Target");
});

test("Backlinks snippet: falls back to source_rel_path when empty after cleaning", () => {
  assert.equal(formatBacklinkSnippet("", "notes/Source.md"), "notes/Source.md");
  assert.equal(formatBacklinkSnippet("   ", "notes/Source.md"), "notes/Source.md");
  assert.equal(formatBacklinkSnippet("- [ ] ", "notes/Source.md"), "notes/Source.md");
  assert.equal(formatBacklinkSnippet("<!-- only comment -->", "notes/Source.md"), "notes/Source.md");
});

test("Backlinks render: escapes HTML safely so tags never execute", () => {
  const listEl = {
    innerHTML: "",
    querySelectorAll: () => [],
  };
  const status = createStatusHandlers({
    el: {
      backlinksSection: { hidden: true },
      backlinksCount: { textContent: "" },
      backlinksList: listEl,
    },
    state: { backlinksRequestSeq: 0, currentFile: "Target.md" },
    openNote: () => {},
  });

  status.renderBacklinks([
    {
      source_rel_path: "A.md",
      source_title: "A",
      snippet: '<img src=x onerror=alert(1)> <script>alert(1)</script> <b>hi</b> a < b [[Target]]',
    },
  ]);

  assert.doesNotMatch(listEl.innerHTML, /<img\b/i);
  assert.doesNotMatch(listEl.innerHTML, /<script\b/i);
  assert.doesNotMatch(listEl.innerHTML, /<b>/i);
  assert.match(listEl.innerHTML, /hi a &lt; b Target/);
});

test("Backlinks snippet: handles nested parentheses in link/image URLs and escaped punctuation", () => {
  assert.equal(formatBacklinkSnippet("[[T]] [a](folder/a_(b).md)"), "T a");
  assert.equal(formatBacklinkSnippet("[[T]] [wiki](https://en.wikipedia.org/wiki/Foo_(bar))"), "T wiki");
  assert.equal(formatBacklinkSnippet("[[T]] [label](folder/a_(b"), "T label");
  assert.equal(formatBacklinkSnippet("[[T]] ![pic](folder/a_(b"), "T pic");
  assert.equal(formatBacklinkSnippet("[[T]] ![](folder/a_(b"), "T a_(b");
  assert.equal(formatBacklinkSnippet("[[T]] ![pic](folder/a_(b).png)"), "T pic");
  assert.equal(formatBacklinkSnippet("[[T]] ![](folder/a_(b).png)"), "T a_(b).png");
  assert.equal(formatBacklinkSnippet("[[T]] [**strong**](url) \\*star\\*"), "T strong *star*");
  assert.equal(formatBacklinkSnippet("\\_under\\_ \\[lit\\] \\\\slash"), "_under_ [lit] \\slash");

  const listEl = { innerHTML: "", querySelectorAll: () => [] };
  const status = createStatusHandlers({
    el: { backlinksSection: { hidden: true }, backlinksCount: { textContent: "" }, backlinksList: listEl },
    state: { backlinksRequestSeq: 0, currentFile: "T.md" },
    openNote: () => {},
  });
  status.renderBacklinks([
    { source_rel_path: "A.md", source_title: "A", snippet: "[[T]] \\<script\\>alert(1)\\</script\\> \\*ok\\*" },
  ]);
  assert.doesNotMatch(listEl.innerHTML, /<script>/i);
  assert.match(listEl.innerHTML, /T &lt;script&gt;alert\(1\)&lt;\/script&gt; \*ok\*/);
});

test("Backlinks snippet: Rust extract_snippet stays unchanged", () => {
  const linksRs = fs.readFileSync(path.join(ROOT, "core-engine/src/markdown/links.rs"), "utf8");
  assert.match(linksRs, /pub fn extract_snippet\(markdown: &str, target_needle: &str\) -> String/);
  assert.match(linksRs, /let cleaned = raw\.trim_start_matches\('#'\)\.trim\(\);/);
});
