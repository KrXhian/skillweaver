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

/* In-browser Tauri IPC shim powering the static Skillweaver web demo.
 * Activates only when the real Tauri runtime is absent. Zero network calls. */
(function () {
  "use strict";

  if (window.__TAURI__ && window.__TAURI__.core && typeof window.__TAURI__.core.invoke === "function") {
    return;
  }

  var APP_VERSION = "1.7.1";
  var VAULT_ROOT = "/skillweaver-demo";
  var VAULT_NAME = "skillweaver-demo";
  var IS_EMBED = /[?&]embed=1\b/.test(location.search);

  var nextBlockNum = 1;
  function makeBlockId() {
    return "dm-" + (nextBlockNum++);
  }

  function normRel(p) {
    var s = String(p || "").replace(/\\/g, "/").trim();
    s = s.replace(/^\/+/, "").replace(/\/+$/, "");
    return s;
  }

  function dirOf(rel) {
    var n = normRel(rel);
    var idx = n.lastIndexOf("/");
    return idx === -1 ? "" : n.slice(0, idx);
  }

  function baseOf(rel) {
    var n = normRel(rel);
    var idx = n.lastIndexOf("/");
    return idx === -1 ? n : n.slice(idx + 1);
  }

  function stripMdExt(name) {
    return String(name || "").replace(/\.md$/i, "");
  }

  function titleFromRel(rel) {
    return stripMdExt(baseOf(rel));
  }

  function hashText(str) {
    var s = String(str || "");
    var h1 = 0xdeadbeef ^ s.length;
    var h2 = 0x41c6ce57 ^ s.length;
    for (var i = 0; i < s.length; i++) {
      var ch = s.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761);
      h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (h2 >>> 0).toString(16).padStart(8, "0") + (h1 >>> 0).toString(16).padStart(8, "0");
  }

  function estTokens(text) {
    return Math.max(1, Math.ceil(String(text || "").length / 4));
  }

  function stripTrailingBlockId(line) {
    var m = /\s+\^([A-Za-z0-9_-]{1,64})\s*$/.exec(line);
    if (!m) return { text: line, blockId: null };
    return { text: line.slice(0, m.index), blockId: m[1] };
  }

  function splitTableRow(line) {
    var trimmed = line.trim();
    if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
    if (trimmed.endsWith("|")) trimmed = trimmed.slice(0, -1);
    var cells = [];
    var cur = "";
    for (var i = 0; i < trimmed.length; i++) {
      if (trimmed[i] === "\\" && i + 1 < trimmed.length && trimmed[i + 1] === "|") {
        cur += "|";
        i++;
      } else if (trimmed[i] === "|") {
        cells.push(cur.trim());
        cur = "";
      } else {
        cur += trimmed[i];
      }
    }
    cells.push(cur.trim());
    return cells;
  }

  function isTableSeparatorLine(line) {
    var t = line.trim();
    if (!t.includes("|") && !t.includes("-")) return false;
    var parts = splitTableRow(t);
    if (!parts.length) return false;
    return parts.every(function (cell) {
      return /^:?-{2,}:?$/.test(cell.replace(/\s+/g, ""));
    });
  }

  function parseAlignments(sepLine) {
    return splitTableRow(sepLine).map(function (cell) {
      var c = cell.replace(/\s+/g, "");
      var left = c.startsWith(":");
      var right = c.endsWith(":");
      if (left && right) return "center";
      if (right) return "right";
      if (left) return "left";
      return "none";
    });
  }

  function parseTableWidthMeta(line) {
    var m = /^<!--\s*sw:widths=([0-9,\s]+)\s*-->$/.exec(line.trim());
    if (!m) return null;
    return m[1].split(",").map(function (v) {
      return Math.max(60, Math.min(800, parseInt(v.trim(), 10) || 160));
    });
  }

  function parseMarkdown(rawMd) {
    var text = String(rawMd || "").replace(/\r\n/g, "\n");
    var lines = text.split("\n");
    var blocks = [];
    var i = 0;

    if (lines[0] === "---") {
      var endFm = -1;
      for (var k = 1; k < lines.length; k++) {
        if (lines[k] === "---" || lines[k] === "...") {
          endFm = k;
          break;
        }
      }
      if (endFm > 0) {
        blocks.push({
          type: "frontmatter",
          id: makeBlockId(),
          raw: lines.slice(1, endFm).join("\n"),
        });
        i = endFm + 1;
      }
    }

    while (i < lines.length) {
      var line = lines[i];

      if (line.trim() === "") {
        i++;
        continue;
      }

      // Fenced code block
      var fence = /^(\s*)(`{3,}|~{3,})(.*)$/.exec(line);
      if (fence) {
        var indentSpaces = Math.min(6, Math.floor(fence[1].length / 2));
        var marker = fence[2];
        var lang = fence[3].trim();
        var bodyLines = [];
        i++;
        while (i < lines.length && !new RegExp("^\\s*" + marker[0] + "{" + marker.length + ",}\\s*$").test(lines[i])) {
          bodyLines.push(lines[i]);
          i++;
        }
        if (i < lines.length) i++;
        var codeBlock = {
          type: "code",
          id: makeBlockId(),
          language: lang,
          content: bodyLines.join("\n"),
        };
        if (indentSpaces > 0) codeBlock.indent = indentSpaces;
        blocks.push(codeBlock);
        continue;
      }

      // Display math block $$ ... $$
      if (line.trim().startsWith("$$")) {
        var trimmedMath = line.trim();
        if (trimmedMath.length > 4 && trimmedMath.endsWith("$$")) {
          blocks.push({
            type: "math",
            id: makeBlockId(),
            content: trimmedMath.slice(2, -2).trim(),
          });
          i++;
          continue;
        }
        var mathLines = [];
        var afterOpen = trimmedMath.slice(2);
        if (afterOpen.trim()) mathLines.push(afterOpen);
        i++;
        while (i < lines.length && !lines[i].trim().endsWith("$$")) {
          mathLines.push(lines[i]);
          i++;
        }
        if (i < lines.length) {
          var beforeClose = lines[i].trim().slice(0, -2);
          if (beforeClose.trim()) mathLines.push(beforeClose);
          i++;
        }
        blocks.push({
          type: "math",
          id: makeBlockId(),
          content: mathLines.join("\n").trim(),
        });
        continue;
      }

      // Divider
      if (/^\s*([-*_])\s*\1\s*\1[\s\-*_]*$/.test(line) && !line.trim().startsWith("- [")) {
        var divId = stripTrailingBlockId(line);
        var divBlock = { type: "divider", id: makeBlockId() };
        if (divId.blockId) divBlock.block_id = divId.blockId;
        blocks.push(divBlock);
        i++;
        continue;
      }

      // Heading
      var hm = /^(#{1,6})\s+(.*)$/.exec(line);
      if (hm) {
        var hStripped = stripTrailingBlockId(hm[2]);
        var hBlock = {
          type: "heading",
          id: makeBlockId(),
          level: hm[1].length,
          content: hStripped.text,
        };
        if (hStripped.blockId) hBlock.block_id = hStripped.blockId;
        blocks.push(hBlock);
        i++;
        continue;
      }

      // Optional table width comment followed by GFM table
      var pendingWidths = parseTableWidthMeta(line);
      if (pendingWidths && i + 2 < lines.length && lines[i + 1].includes("|") && isTableSeparatorLine(lines[i + 2])) {
        i++;
        line = lines[i];
      } else {
        pendingWidths = null;
      }

      // GFM Table
      if (line.includes("|") && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1])) {
        var headerCells = splitTableRow(line);
        var alignments = parseAlignments(lines[i + 1]);
        var rows = [headerCells];
        i += 2;
        while (i < lines.length && lines[i].trim() !== "" && lines[i].includes("|")) {
          if (lines[i].trim().startsWith("^")) break;
          rows.push(splitTableRow(lines[i]));
          i++;
        }
        var colCount = Math.max.apply(null, rows.map(function (r) { return r.length; }).concat([1]));
        rows = rows.map(function (r) {
          while (r.length < colCount) r.push("");
          return r.slice(0, colCount);
        });
        while (alignments.length < colCount) alignments.push("none");
        var colWidths = pendingWidths && pendingWidths.length === colCount
          ? pendingWidths
          : new Array(colCount).fill(Math.max(120, Math.min(220, Math.round(640 / colCount))));
        var tblBlock = {
          type: "table",
          id: makeBlockId(),
          alignments: alignments.slice(0, colCount),
          col_widths: colWidths,
          rows: rows,
        };
        if (i < lines.length && /^\^([A-Za-z0-9_-]{1,64})\s*$/.test(lines[i].trim())) {
          tblBlock.block_id = lines[i].trim().slice(1);
          i++;
        }
        blocks.push(tblBlock);
        continue;
      }

      // Standalone image
      var im = /^!\[([^\]]*)\]\(([^)]+)\)(?:\s+\^([A-Za-z0-9_-]{1,64}))?\s*$/.exec(line.trim());
      if (im) {
        var imgBlock = {
          type: "image",
          id: makeBlockId(),
          alt: im[1],
          src: im[2],
        };
        if (im[3]) imgBlock.block_id = im[3];
        blocks.push(imgBlock);
        i++;
        continue;
      }

      // Todo list item
      var tm = /^(\s*)[-*+]\s+\[([ xX])\]\s+(.*)$/.exec(line);
      if (tm) {
        var tStripped = stripTrailingBlockId(tm[3]);
        var todoBlock = {
          type: "todo",
          id: makeBlockId(),
          checked: tm[2].toLowerCase() === "x",
          content: tStripped.text,
        };
        var tIndent = Math.min(6, Math.floor(tm[1].length / 2));
        if (tIndent > 0) todoBlock.indent = tIndent;
        if (tStripped.blockId) todoBlock.block_id = tStripped.blockId;
        blocks.push(todoBlock);
        i++;
        continue;
      }

      // Bullet list item
      var bm = /^(\s*)[-*+]\s+(.*)$/.exec(line);
      if (bm) {
        var bStripped = stripTrailingBlockId(bm[2]);
        var bBlock = {
          type: "bullet_list",
          id: makeBlockId(),
          content: bStripped.text,
        };
        var bIndent = Math.min(6, Math.floor(bm[1].length / 2));
        if (bIndent > 0) bBlock.indent = bIndent;
        if (bStripped.blockId) bBlock.block_id = bStripped.blockId;
        blocks.push(bBlock);
        i++;
        continue;
      }

      // Numbered list item
      var nm = /^(\s*)(\d+)\.\s+(.*)$/.exec(line);
      if (nm) {
        var nStripped = stripTrailingBlockId(nm[3]);
        var nBlock = {
          type: "numbered_list",
          id: makeBlockId(),
          content: nStripped.text,
        };
        var startNum = parseInt(nm[2], 10);
        if (startNum > 1) nBlock.start = startNum;
        var nIndent = Math.min(6, Math.floor(nm[1].length / 2));
        if (nIndent > 0) nBlock.indent = nIndent;
        if (nStripped.blockId) nBlock.block_id = nStripped.blockId;
        blocks.push(nBlock);
        i++;
        continue;
      }

      // Blockquote
      var qm = /^(\s*)>\s?(.*)$/.exec(line);
      if (qm) {
        var qLines = [qm[2]];
        var qIndent = Math.min(6, Math.floor(qm[1].length / 2));
        i++;
        while (i < lines.length && /^\s*>\s?(.*)$/.test(lines[i])) {
          qLines.push(lines[i].replace(/^\s*>\s?/, ""));
          i++;
        }
        var qLast = stripTrailingBlockId(qLines[qLines.length - 1]);
        qLines[qLines.length - 1] = qLast.text;
        var qBlock = {
          type: "quote",
          id: makeBlockId(),
          content: qLines.join("\n"),
        };
        if (qIndent > 0) qBlock.indent = qIndent;
        if (qLast.blockId) qBlock.block_id = qLast.blockId;
        blocks.push(qBlock);
        continue;
      }

      // Paragraph
      var pIndentMatch = /^(\s*)(.*)$/.exec(line);
      var pIndent = Math.min(6, Math.floor(pIndentMatch[1].length / 2));
      var pStripped = stripTrailingBlockId(pIndentMatch[2]);
      var pBlock = {
        type: "paragraph",
        id: makeBlockId(),
        content: pStripped.text,
      };
      if (pIndent > 0) pBlock.indent = pIndent;
      if (pStripped.blockId) pBlock.block_id = pStripped.blockId;
      blocks.push(pBlock);
      i++;
    }

    if (!blocks.length) {
      blocks.push({ type: "paragraph", id: makeBlockId(), content: "" });
    }
    return blocks;
  }

  function serializeMarkdown(blocks) {
    var out = [];
    var list = Array.isArray(blocks) ? blocks : [];
    for (var i = 0; i < list.length; i++) {
      var b = list[i];
      if (!b || !b.type) continue;
      var pad = b.indent ? "  ".repeat(Math.max(0, b.indent)) : "";
      var idSuffix = b.block_id ? " ^" + b.block_id : "";

      switch (b.type) {
        case "frontmatter":
          out.push("---\n" + String(b.raw || "") + "\n---");
          break;
        case "raw_markdown":
          out.push(String(b.raw || "") + idSuffix);
          break;
        case "heading":
          out.push("#".repeat(Math.max(1, Math.min(6, b.level || 1))) + " " + String(b.content || "") + idSuffix);
          break;
        case "paragraph":
          out.push(pad + String(b.content || "") + idSuffix);
          break;
        case "bullet_list":
          out.push(pad + "- " + String(b.content || "") + idSuffix);
          break;
        case "numbered_list":
          out.push(pad + (b.start && b.start > 1 ? b.start : 1) + ". " + String(b.content || "") + idSuffix);
          break;
        case "todo":
          out.push(pad + "- [" + (b.checked ? "x" : " ") + "] " + String(b.content || "") + idSuffix);
          break;
        case "quote": {
          var ql = String(b.content || "").split("\n").map(function (l) { return pad + "> " + l; });
          if (idSuffix) ql[ql.length - 1] += idSuffix;
          out.push(ql.join("\n"));
          break;
        }
        case "divider":
          out.push("---" + idSuffix);
          break;
        case "code":
          out.push(pad + "```" + String(b.language || "") + "\n" + String(b.content || "") + "\n" + pad + "```");
          break;
        case "math":
          out.push("$$\n" + String(b.content || "") + "\n$$");
          break;
        case "image":
          out.push("![" + String(b.alt || "") + "](" + String(b.src || "") + ")" + idSuffix);
          break;
        case "table": {
          var rows = Array.isArray(b.rows) && b.rows.length ? b.rows : [[""]];
          var cols = rows[0].length || 1;
          var aligns = Array.isArray(b.alignments) ? b.alignments : [];
          var sep = [];
          for (var c = 0; c < cols; c++) {
            var a = aligns[c] || "none";
            if (a === "center") sep.push(":---:");
            else if (a === "right") sep.push("---:");
            else if (a === "left") sep.push(":---");
            else sep.push("---");
          }
          var tLines = [];
          if (Array.isArray(b.col_widths) && b.col_widths.length === cols) {
            tLines.push("<!-- sw:widths=" + b.col_widths.join(",") + " -->");
          }
          tLines.push("| " + rows[0].map(function (v) { return String(v || "").replace(/\|/g, "\\|"); }).join(" | ") + " |");
          tLines.push("| " + sep.join(" | ") + " |");
          for (var r = 1; r < rows.length; r++) {
            tLines.push("| " + rows[r].map(function (v) { return String(v || "").replace(/\|/g, "\\|"); }).join(" | ") + " |");
          }
          if (b.block_id) tLines.push("^" + b.block_id);
          out.push(tLines.join("\n"));
          break;
        }
        default:
          if (b.content !== undefined) out.push(String(b.content) + idSuffix);
          break;
      }
    }
    return out.join("\n\n") + "\n";
  }

  // Event bus mirroring Tauri event listener registry
  var eventListeners = new Map();
  function emitEvent(name, payload) {
    var list = eventListeners.get(name);
    if (!list) return;
    list.slice().forEach(function (fn) {
      try {
        fn({ event: name, payload: payload });
      } catch (err) {
        console.error("[demo-shim] event handler error:", name, err);
      }
    });
  }

  // Curated 8-note demo vault showcasing Skillweaver features
  var seedNow = Date.now();
  var notes = new Map();
  var extraFolders = new Set(["guides", "research", "skills", "skills/summarize-paper"]);
  var folderProps = new Map([
    ["guides", [{ key: "audience", value: "new users" }, { key: "status", value: "current" }]],
    ["research", [{ key: "topic", value: "graph algorithms" }, { key: "benchmark", value: "10k notes" }]],
  ]);
  var folderTemplates = new Map([
    ["guides", [{
      file_name: "Feature Guide.md",
      rel_path: "guides/.skillweaver/templates/Feature Guide.md",
      name: "Feature Guide",
      description: "Concise walkthrough template for Skillweaver features",
      body: "# Feature Title\n\nShort summary of what this feature does.\n\n## Try It\n\n- [ ] Step one\n- [ ] Step two\n",
    }]],
  ]);

  function addSeedNote(rel, rawMd, ageMins) {
    var key = normRel(rel);
    notes.set(key, {
      rel_path: key,
      note_id: "note-" + hashText(key).slice(0, 10),
      raw_md: rawMd,
      modified_ms: seedNow - (ageMins || 0) * 60000,
    });
  }

  addSeedNote("Welcome.md", [
    "# Welcome to Skillweaver",
    "",
    "This is a **live, 1:1 browser preview** of the Skillweaver v" + APP_VERSION + " desktop UI. Everything runs locally in your browser memory with zero network calls or API fees, so feel free to type, drag, and break things. Reloading the page resets the demo vault.",
    "",
    "> **Tip:** Try switching the **Time-of-Day Pond** slider in the bottom-left corner between Morning, Afternoon, and Night. Click the little frog sitting on the lily pad to watch it hop around. ^welcome-tip",
    "",
    "## Things to try right now",
    "",
    "- [x] Drag the 6-dot handle on any column or row below to reorder the table",
    "- [ ] Select a table column and press `Ctrl+L`, `Ctrl+E`, or `Ctrl+R` to align it",
    "- [ ] Click the frog button in the bottom-right corner (or press `Ctrl+J`) to ask Frobbly",
    "- [ ] Open the Knowledge Graph from the top bar (or press `Ctrl+G`) and toggle Clusters",
    "- [ ] Type `/` on an empty line for the slash menu, or `@@` to insert a `[[wikilink]]`",
    "",
    "## Interactive Table",
    "",
    "<!-- sw:widths=175,130,220,120 -->",
    "| Feature | Shortcut | What It Does | Status |",
    "| :--- | :---: | :--- | ---: |",
    "| Block Editor | `Ctrl+Shift+T` | Structured blocks over plain `.md` files | Ready |",
    "| Knowledge Graph | `Ctrl+G` | Weighted edges & topic clusters | Ready |",
    "| Frobbly Panel | `Ctrl+J` | Context-aware assistant (demo mode) | Demo |",
    "| Time-of-Day Pond | Slider | Morning, Afternoon, and Night themes | Ready |",
    "",
    "## Math & Code",
    "",
    "Skillweaver ships offline KaTeX rendering for equations like $E = mc^2$ and PageRank authority:",
    "",
    "$$",
    "PR(u) = \\frac{1 - d}{N} + d \\sum_{v \\in B(u)} \\frac{w(v, u)}{W_{\\text{out}}(v)} \\, PR(v)",
    "$$",
    "",
    "```rust",
    "// Zero-dependency core engine compiles to a single 6.8 MiB Windows binary",
    "pub fn welcome(vault: &str) -> String {",
    "    format!(\"Opened {} with plain .md files\", vault)",
    "}",
    "```",
    "",
    "## Connected Notes",
    "",
    "Explore [[guides/Block Editor & Tables|Block Editor & Tables]], inspect the [[guides/Knowledge Graph|Knowledge Graph]] and [[research/Leiden Clustering|Leiden Clustering]], check [[research/PageRank Authority|PageRank Authority]], or read about [[guides/Frobbly & MCP|Frobbly & MCP]] and the [[Roadmap]].",
  ].join("\n"), 2);

  addSeedNote("guides/Block Editor & Tables.md", [
    "# Block Editor & Tables",
    "",
    "Skillweaver blends Notion-style structured blocks with plain `.md` files on disk. Every paragraph, heading, checklist, math block, and table serializes cleanly back to readable Markdown.",
    "",
    "## Table Alignment & Drag-to-Reorder",
    "",
    "- Grab the **6-dot pill handle** on a table column header or body row to drag-reorder it with a floating ghost and drop indicator.",
    "- Releasing outside the table boundary cancels the drag safely without saving.",
    "- Select a column and press `Ctrl+L` (left), `Ctrl+E` (center), or `Ctrl+R` (right). Inside a cell, `Ctrl+E` stays bound to inline code.",
    "- Full Undo/Redo (`Ctrl+Z` / `Ctrl+Y`) preserves alignments and custom column widths.",
    "",
    "## Useful Shortcuts",
    "",
    "- `Ctrl+P` opens the Quick Switcher.",
    "- `Ctrl+Shift+M` toggles Raw Markdown view.",
    "- `Alt+H` opens Note History (simulated in this web demo).",
    "- `Ctrl+,` opens Settings with Appearance, Shortcuts, and Performance mode.",
    "",
    "Back to [[Welcome]] or dive into [[guides/Knowledge Graph|Knowledge Graph]].",
  ].join("\n"), 18);

  addSeedNote("guides/Knowledge Graph.md", [
    "# Knowledge Graph",
    "",
    "The side-docked and fullscreen graph visualizes every `[[wikilink]]` across your vault. Repeated citations strengthen edge weight, pulling closely related notes together.",
    "",
    "## Reading the Graph",
    "",
    "- **Node color:** Follows folder groups or Leiden topic clusters when **Clusters** (`B`) is enabled.",
    "- **Arrows:** Reciprocal links merge into bidirectional arrows; one-way citations keep a single directional arrow.",
    "- **Flat crisp styling:** Zero outer blur halos in Night mode for clean readability.",
    "",
    "See the math behind [[research/Leiden Clustering|Leiden Clustering]] and [[research/PageRank Authority|PageRank Authority]]. Also linked from [[Welcome]] and [[guides/Frobbly & MCP|Frobbly & MCP]].",
  ].join("\n"), 45);

  addSeedNote("guides/Frobbly & MCP.md", [
    "# Frobbly & MCP",
    "",
    "Click the circular frog button at the bottom-right (or press `Ctrl+J`) to open **Frobbly**. In the desktop app, Frobbly connects directly to your own OpenAI, Anthropic, Gemini, OpenRouter, Ollama, or custom BYOK key encrypted with Windows DPAPI.",
    "",
    "> In this web demo, Frobbly runs with local scripted replies so there is zero API cost and your browser sends no data anywhere.",
    "",
    "## Built-in MCP Server",
    "",
    "Run `skillweaver.exe --mcp` on the desktop to expose your vault to external coding agents in read-only mode by default (8 tools). Pass `--allow-writes` to enable `create_note` and `append_to_note` with optimistic `expected_hash` concurrency.",
    "",
    "Try inspecting the sample skill [[skills/summarize-paper/SKILL|summarize-paper]] or return to [[Welcome]].",
  ].join("\n"), 90);

  addSeedNote("research/Leiden Clustering.md", [
    "# Leiden Clustering",
    "",
    "On the desktop, Rust runs deterministic citation-weighted multi-level Leiden clustering across 10,000 notes in **14.04 ms** with zero LLM calls.",
    "",
    "## Modularity Objective",
    "",
    "$$",
    "Q = \\frac{1}{2m} \\sum_{i,j} \\left[ A_{ij} - \\gamma \\frac{k_i k_j}{2m} \\right] \\delta(c_i, c_j)",
    "$$",
    "",
    "## Pipeline",
    "",
    "```mermaid",
    "flowchart LR",
    "  A[\"Plain .md Vault\"] --> B[\"Parallel Link Parse\"]",
    "  B --> C[\"Weighted Graph\"]",
    "  C --> D[\"PageRank + Leiden\"]",
    "  D --> E[\"WebGL2 / 2D Canvas\"]",
    "```",
    "",
    "Pairs directly with [[research/PageRank Authority|PageRank Authority]] inside the [[guides/Knowledge Graph|Knowledge Graph]]. Back to [[Welcome]].",
  ].join("\n"), 140);

  addSeedNote("research/PageRank Authority.md", [
    "# PageRank Authority",
    "",
    "Skillweaver computes citation-weighted PageRank across 10,000 notes and 49,975 links in **0.48 ms** inside the Rust core engine.",
    "",
    "| Metric (10k notes) | Median Time | Cache |",
    "| :--- | ---: | :--- |",
    "| PageRank authority | `0.48 ms` | In-memory |",
    "| Leiden clustering | `14.04 ms` | `.swidx` |",
    "| BM25 search load | `3.37 ms` | `.swftx` v2 |",
    "",
    "Used to size hub nodes in [[guides/Knowledge Graph|Knowledge Graph]], group topics in [[research/Leiden Clustering|Leiden Clustering]], and rank context returned to [[guides/Frobbly & MCP|Frobbly & MCP]].",
  ].join("\n"), 220);

  addSeedNote("skills/summarize-paper/SKILL.md", [
    "---",
    "name: summarize-paper",
    "description: Turn research notes into concise findings, benchmarks, and follow-up links.",
    "---",
    "",
    "# Summarize Paper Skill",
    "",
    "Reusable `SKILL.md` workflow stored directly in your vault. Mention `@summarize-paper` inside [[guides/Frobbly & MCP|Frobbly & MCP]] to apply this structure.",
    "",
    "## Output Format",
    "",
    "1. **One-line thesis:** State the core contribution in plain language.",
    "2. **Measured numbers:** List exact benchmark figures from the note.",
    "3. **Open questions:** Flag assumptions or follow-up work.",
    "",
    "Example source notes: [[research/Leiden Clustering|Leiden Clustering]] and [[research/PageRank Authority|PageRank Authority]].",
  ].join("\n"), 320);

  addSeedNote("Roadmap.md", [
    "# Roadmap",
    "",
    "## v1.7.0 (Current Preview)",
    "",
    "- [x] Markdown-preserving saves, atomic conflict safety & session-scoped crash recovery",
    "- [x] Global Read Mode, Workspaces switcher & per-workspace last-note memory",
    "- [x] Callout type dropdown, node-preserving formatting & type-in-bold/italic",
    "- [x] Multi-column table reorder, scroll-safe Undo & viewBox-only SVG sizing",
    "- [x] Fixed top bar with note-only zoom, Morning aqua palette & 8-tab Settings",
    "- [x] Knowledge Graph defaulting to This note, system tray pre-warming & Save power option",
    "",
    "## v1.7.1 (Planned)",
    "",
    "- [ ] AI hardening and permission audit",
    "- [ ] Signed auto-updater (safe save + path handling)",
    "- [ ] Lower AI token cost",
    "",
    "Return to [[Welcome]] or browse [[guides/Block Editor & Tables|Block Editor & Tables]].",
  ].join("\n"), 600);

  // In-memory history store (seeded with 1 initial revision per note)
  var historyConfig = {
    enabled: false,
    share_in_git: false,
    max_versions: 10,
    retention_broken: false,
    history_bytes: 0,
    warning: null,
  };
  var trashEntries = [];
  var recoveryDrafts = [];
  var recoverySnapshots = [];
  var nextSnapshotNum = 1;
  var nextTrashNum = 1;
  var nextRecordId = 1;
  var historyByNoteId = new Map();
  var deletedNotes = [];

  function recordHistoryVersion(note, rawMd, kind) {
    if (!historyConfig.enabled || !note) return;
    var list = historyByNoteId.get(note.note_id) || [];
    var contentHash = hashText(rawMd);
    if (list.length && list[0].content_hash === contentHash && kind === "autosave") {
      return;
    }
    var rec = {
      record_id: nextRecordId++,
      note_id: note.note_id,
      rel_path: note.rel_path,
      kind: kind || "autosave",
      timestamp_ms: Date.now(),
      byte_len: rawMd.length,
      content_hash: contentHash,
      raw_md: rawMd,
    };
    list.unshift(rec);
    if (list.length > 10) list.length = 10;
    historyByNoteId.set(note.note_id, list);
  }

  notes.forEach(function (n) {
    recordHistoryVersion(n, n.raw_md, "initial");
  });

  // In-memory UI, AI, chat, and graph state
  var uiPrefs = {
    last_folder: VAULT_ROOT,
    last_file: "Welcome.md",
    theme: (function () {
      if (IS_EMBED) {
        try {
          var parentTheme = window.parent && window.parent !== window
            ? window.parent.document.documentElement.getAttribute("data-theme")
            : null;
          if (parentTheme === "dark") return "night";
          if (parentTheme === "light") return "morning";
        } catch (_) {}
        try {
          var siteTheme = localStorage.getItem("skillweaver-site-theme");
          if (siteTheme === "dark") return "night";
          if (siteTheme === "light") return "morning";
        } catch (_) {}
        if (window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches) {
          return "night";
        }
        return "morning";
      }
      try {
        var t = localStorage.getItem("skillweaver.theme");
        if (t === "morning" || t === "afternoon" || t === "night") return t;
      } catch (_) {}
      return "morning";
    })(),
    sidebar_width: IS_EMBED ? 220 : 244,
    sidebar_collapsed: (typeof window !== "undefined" && window.innerWidth <= 640),
    terminal_height: 210,
    ai_panel_width: IS_EMBED ? 300 : 340,
    ai_panel_open: false,
    zoom_percent: 100,
    zoom_schema_version: 1,
    close_to_tray: true,
    launch_at_login: false,
    graphics_mode: "auto",
    read_mode: false,
    workspaces: [VAULT_ROOT],
    last_files_by_workspace: { [VAULT_ROOT]: "Welcome.md" },
    show_token_count: false,
    show_code_math_toolbar: false,
    format_bar_visible: null,
    editor_width_mode: null,
    reduce_animations: null,
    collapsed_headings: {},
  };

  var aiPrefs = {
    provider: "openai",
    api_key: "",
    base_url: "https://api.openai.com/v1/chat/completions",
    model: "frobbly-demo",
    active_profile_id: "demo-profile",
    profiles: [{
      id: "demo-profile",
      name: "Demo Mode (Local)",
      provider: "openai",
      api_key: "demo",
      base_url: "https://api.openai.com/v1/chat/completions",
      model: "frobbly-demo",
    }],
    web_search_provider: "duckduckgo",
    web_search_api_key: "",
    web_search_base_url: "",
  };

  var chats = new Map();
  var skillsStore = new Map();
  var graphGeneration = 1;
  var activeStreamTimers = [];
  var isMaximized = false;
  var isFullscreen = false;

  function cancelDemoStream() {
    while (activeStreamTimers.length) {
      clearTimeout(activeStreamTimers.pop());
    }
  }

  function listSkillEntries() {
    var result = [];
    notes.forEach(function (n) {
      if (/^skills\/[^/]+\/SKILL\.md$/i.test(n.rel_path)) {
        var slug = n.rel_path.split("/")[1];
        var nameMatch = /^name:\s*(.+)$/m.exec(n.raw_md);
        var descMatch = /^description:\s*(.+)$/m.exec(n.raw_md);
        result.push({
          id: "vault:" + slug,
          slug: slug,
          name: nameMatch ? nameMatch[1].trim() : slug,
          description: descMatch ? descMatch[1].trim() : "Vault skill",
          scope: "vault",
          rel_path: n.rel_path,
          body: n.raw_md,
        });
      }
    });
    skillsStore.forEach(function (sk) {
      result.push(sk);
    });
    return result;
  }

  function extractWikilinks(rawMd) {
    var links = [];
    var re = /\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|([^\]]*))?\]\]/g;
    var m;
    while ((m = re.exec(String(rawMd || ""))) !== null) {
      links.push({ target: m[1].trim(), label: m[2] ? m[2].trim() : null });
    }
    return links;
  }

  function resolveLinkTarget(target) {
    var clean = normRel(target);
    if (!clean) return null;
    var lower = clean.toLowerCase();
    var withMd = lower.endsWith(".md") ? lower : lower + ".md";
    var found = null;
    notes.forEach(function (n) {
      if (found) return;
      var nl = n.rel_path.toLowerCase();
      if (nl === withMd || stripMdExt(nl) === lower || stripMdExt(baseOf(nl)) === lower || baseOf(nl) === withMd) {
        found = n.rel_path;
      }
    });
    return found;
  }

  function computeBacklinks(relPath) {
    var targetNorm = normRel(relPath).toLowerCase();
    var targetStem = stripMdExt(baseOf(targetNorm));
    var out = [];
    notes.forEach(function (n) {
      if (n.rel_path.toLowerCase() === targetNorm) return;
      var links = extractWikilinks(n.raw_md);
      var hit = links.some(function (l) {
        var resolved = resolveLinkTarget(l.target);
        if (resolved && resolved.toLowerCase() === targetNorm) return true;
        return stripMdExt(baseOf(normRel(l.target))).toLowerCase() === targetStem;
      });
      if (hit) {
        var lines = n.raw_md.split("\n");
        var snippetLine = lines.find(function (ln) {
          return ln.includes("[[") && (ln.toLowerCase().includes(targetStem) || ln.toLowerCase().includes(stripMdExt(targetNorm)));
        }) || lines.find(function (ln) { return ln.trim() && !ln.startsWith("#"); }) || "";
        out.push({
          source_rel_path: n.rel_path,
          source_title: titleFromRel(n.rel_path),
          snippet: snippetLine.trim().slice(0, 140),
        });
      }
    });
    return out;
  }

  function buildTree() {
    var rootChildren = [];
    var dirMap = new Map();

    function ensureDir(dirRel) {
      var clean = normRel(dirRel);
      if (!clean) return rootChildren;
      if (dirMap.has(clean)) return dirMap.get(clean).children;
      var parentList = ensureDir(dirOf(clean));
      var node = {
        name: baseOf(clean),
        rel_path: clean,
        is_dir: true,
        has_children: true,
        children: [],
      };
      dirMap.set(clean, node);
      parentList.push(node);
      return node.children;
    }

    extraFolders.forEach(function (f) { ensureDir(f); });
    notes.forEach(function (n) {
      var parentList = ensureDir(dirOf(n.rel_path));
      parentList.push({
        name: baseOf(n.rel_path),
        rel_path: n.rel_path,
        is_dir: false,
        has_children: false,
        children: [],
      });
    });

    function sortNodes(arr) {
      arr.sort(function (a, b) {
        if (a.is_dir !== b.is_dir) return a.is_dir ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
      arr.forEach(function (node) {
        if (node.is_dir) {
          sortNodes(node.children);
          node.has_children = node.children.length > 0;
        }
      });
    }
    sortNodes(rootChildren);
    return rootChildren;
  }

  function buildVaultSnapshot(initialFile) {
    var pages = [];
    notes.forEach(function (n) {
      pages.push({
        rel_path: n.rel_path,
        title: titleFromRel(n.rel_path),
        link_target: stripMdExt(n.rel_path),
        folder: dirOf(n.rel_path),
      });
    });
    pages.sort(function (a, b) { return a.rel_path.localeCompare(b.rel_path); });
    var chosen = initialFile && notes.has(normRel(initialFile))
      ? normRel(initialFile)
      : (notes.has("Welcome.md") ? "Welcome.md" : (pages[0] ? pages[0].rel_path : null));
    return {
      root_path: VAULT_ROOT,
      root_name: VAULT_NAME,
      tree: buildTree(),
      pages: pages,
      initial_file: chosen,
      git_branch: "main",
      assets_dir: "assets",
      tree_lazy: false,
      total_pages: pages.length,
    };
  }

  function buildNotePayload(relPath) {
    var clean = normRel(relPath);
    var note = notes.get(clean);
    if (!note) throw new Error("Note not found: " + clean);
    return {
      rel_path: note.rel_path,
      title: titleFromRel(note.rel_path),
      raw_md: note.raw_md,
      blocks: parseMarkdown(note.raw_md),
      backlinks: computeBacklinks(note.rel_path),
      disk_hash: hashText(note.raw_md),
      mtime_ms: note.modified_ms,
    };
  }

  function buildGraphPayload(knownGeneration) {
    if (typeof knownGeneration === "number" && knownGeneration === graphGeneration) {
      return {
        generation: graphGeneration,
        unchanged: true,
        omitted_ghost_count: 0,
      };
    }
    var nodeList = [];
    var idxById = new Map();
    var folderCommunities = new Map();
    var commList = [];

    function getCommunity(folder) {
      var key = folder ? folder.split("/")[0] : "root";
      if (!folderCommunities.has(key)) {
        var cid = commList.length;
        folderCommunities.set(key, cid);
        commList.push({
          id: cid,
          label: key === "root" ? "Core Notes" : key.charAt(0).toUpperCase() + key.slice(1),
          node_count: 0,
          existing_count: 0,
          top_hubs: [],
          bridge_communities: [],
        });
      }
      return folderCommunities.get(key);
    }

    notes.forEach(function (n) {
      var folder = dirOf(n.rel_path);
      var isSkill = /^skills\//i.test(n.rel_path) && /SKILL\.md$/i.test(n.rel_path);
      var cid = getCommunity(folder);
      var node = {
        id: n.rel_path,
        rel_path: n.rel_path,
        label: titleFromRel(n.rel_path),
        kind: isSkill ? "skill" : "note",
        skill_slug: isSkill ? n.rel_path.split("/")[1] : null,
        folder: folder,
        exists: true,
        degree: 0,
        in_degree: 0,
        out_degree: 0,
        est_tokens: estTokens(n.raw_md),
        pagerank: 0.1,
        community_id: cid,
        community_label: commList[cid].label,
      };
      idxById.set(n.rel_path, nodeList.length);
      nodeList.push(node);
      commList[cid].node_count++;
      commList[cid].existing_count++;
    });

    var edgeWeights = new Map();
    notes.forEach(function (n) {
      var srcIdx = idxById.get(n.rel_path);
      var links = extractWikilinks(n.raw_md);
      links.forEach(function (l) {
        var resolved = resolveLinkTarget(l.target);
        if (!resolved) return;
        var dstIdx = idxById.get(resolved);
        if (dstIdx === undefined || dstIdx === srcIdx) return;
        var key = srcIdx + "->" + dstIdx;
        edgeWeights.set(key, (edgeWeights.get(key) || 0) + 1);
      });
    });

    var triples = [];
    edgeWeights.forEach(function (w, key) {
      var parts = key.split("->");
      var si = parseInt(parts[0], 10);
      var di = parseInt(parts[1], 10);
      triples.push(si, di, w);
      nodeList[si].out_degree++;
      nodeList[si].degree++;
      nodeList[di].in_degree++;
      nodeList[di].degree++;
    });

    // Lightweight PageRank (12 iterations)
    var nCount = nodeList.length || 1;
    var pr = new Array(nCount).fill(1 / nCount);
    var outSum = new Array(nCount).fill(0);
    for (var ti = 0; ti < triples.length; ti += 3) {
      outSum[triples[ti]] += triples[ti + 2];
    }
    for (var it = 0; it < 12; it++) {
      var nextPr = new Array(nCount).fill(0.15 / nCount);
      for (var tj = 0; tj < triples.length; tj += 3) {
        var s = triples[tj];
        var d = triples[tj + 1];
        var w = triples[tj + 2];
        if (outSum[s] > 0) nextPr[d] += 0.85 * pr[s] * (w / outSum[s]);
      }
      pr = nextPr;
    }
    for (var ni = 0; ni < nodeList.length; ni++) {
      nodeList[ni].pagerank = Number(pr[ni].toFixed(4));
    }

    commList.forEach(function (c) {
      var members = nodeList.filter(function (nd) { return nd.community_id === c.id; });
      members.sort(function (a, b) { return b.pagerank - a.pagerank; });
      c.top_hubs = members.slice(0, 3).map(function (nd) { return nd.label; });
    });

    return {
      generation: graphGeneration,
      unchanged: false,
      nodes: nodeList,
      edge_triples: triples,
      communities: commList,
      omitted_ghost_count: 0,
    };
  }

  function searchVault(query) {
    var q = String(query || "").trim().toLowerCase();
    var hits = [];
    notes.forEach(function (n) {
      var title = titleFromRel(n.rel_path);
      var tl = title.toLowerCase();
      var bl = n.raw_md.toLowerCase();
      var score = 0;
      if (!q) score = 1;
      else {
        if (tl.includes(q)) score += 20;
        var pos = bl.indexOf(q);
        if (pos !== -1) score += 10;
      }
      if (score > 0) {
        var idx = q ? bl.indexOf(q) : 0;
        var start = Math.max(0, idx - 32);
        hits.push({
          rank: 0,
          rel_path: n.rel_path,
          title: title,
          score: score,
          excerpt: n.raw_md.slice(start, start + 120).replace(/\n+/g, " ").trim(),
          pagerank: 0.1,
          est_tokens: estTokens(n.raw_md),
        });
      }
    });
    hits.sort(function (a, b) { return b.score - a.score; });
    hits.forEach(function (h, i) { h.rank = i + 1; });
    return hits.slice(0, 20);
  }

  function buildDemoReply(userText, contextPaths) {
    var q = String(userText || "").toLowerCase();
    var ctx = Array.isArray(contextPaths) && contextPaths.length
      ? contextPaths.join(", ")
      : "Welcome.md";
    if (q.includes("graph") || q.includes("cluster") || q.includes("leiden") || q.includes("pagerank")) {
      return "Ribbit! In the desktop build, Skillweaver computes citation-weighted PageRank in **0.48 ms** and Leiden topic clustering in **14.04 ms** across 10,000 notes inside Rust.\n\nTry pressing `Ctrl+G` right here to explore the live graph, then click **Clusters** (`B`) to separate topics.\n\n*Context read (demo):* `" + ctx + "`";
    }
    if (q.includes("table") || q.includes("drag") || q.includes("align")) {
      return "Good question! Tables in Skillweaver v" + APP_VERSION + " support:\n\n- **Drag-to-reorder** columns and body rows via the 6-dot pill handle\n- **Column alignment** with `Ctrl+L`, `Ctrl+E`, and `Ctrl+R` when a column is selected\n- **Safe cancellation** if you release outside the table boundary\n\n*Demo mode:* scripted reply, zero API calls.";
    }
    if (q.includes("theme") || q.includes("pond") || q.includes("frog") || q.includes("morning") || q.includes("night")) {
      return "I live in the pond! Drag the **3-stop Time-of-Day slider** above Settings to switch between **Morning**, **Afternoon**, and **Night** themes.\n\nYou can also click the little blue frog on the lily pad in the sidebar to make it hop, ribbit, or do a flip (3 quick clicks)!";
    }
    return "Ribbit! I am **Frobbly**, running in **local web demo mode** (zero API calls, zero cost).\n\nOn the Windows desktop app, I use your own BYOK key (OpenAI, Anthropic, Gemini, OpenRouter, or Ollama) with DPAPI encryption and live vault tools.\n\nThings to try in this preview:\n- Drag rows or columns in the table inside `Welcome.md`\n- Toggle **Morning / Afternoon / Night** on the pond slider\n- Press `Ctrl+G` to inspect the interactive Knowledge Graph\n- Press `Ctrl+Shift+M` to peek at raw Markdown\n\n*Current note:* `" + ctx + "`";
  }

  function runDemoAiStream(req) {
    cancelDemoStream();
    var reqId = req && req.request_id;
    if (!reqId) return;
    var msgs = Array.isArray(req.messages) ? req.messages : [];
    var lastUser = "";
    for (var i = msgs.length - 1; i >= 0; i--) {
      if (msgs[i] && msgs[i].role === "user") {
        lastUser = typeof msgs[i].content === "string"
          ? msgs[i].content
          : JSON.stringify(msgs[i].content || "");
        break;
      }
    }
    var fullReply = buildDemoReply(lastUser, req.context_paths);
    var chunks = fullReply.match(/.{1,18}(\s|$)|\n+/g) || [fullReply];
    var delay = 80;

    if (req.enable_vault_tools) {
      activeStreamTimers.push(setTimeout(function () {
        emitEvent("ai-stream", {
          request_id: reqId,
          kind: "tool_call",
          tool_call_id: "demo-tc-1",
          tool_name: "search_vault",
          tool_args: JSON.stringify({ query: lastUser.slice(0, 40) || "Welcome" }),
        });
      }, 40));
      activeStreamTimers.push(setTimeout(function () {
        emitEvent("ai-stream", {
          request_id: reqId,
          kind: "tool_result",
          tool_call_id: "demo-tc-1",
          tool_name: "search_vault",
          tool_ok: true,
          tool_status: "ok",
          duration_ms: 4,
          output_preview: "Matched demo notes locally in browser memory",
        });
      }, 170));
      delay = 220;
    }

    chunks.forEach(function (chunk) {
      activeStreamTimers.push(setTimeout(function () {
        emitEvent("ai-stream", {
          request_id: reqId,
          kind: "delta",
          text: chunk,
        });
      }, delay));
      delay += 22;
    });

    activeStreamTimers.push(setTimeout(function () {
      emitEvent("ai-stream", {
        request_id: reqId,
        kind: "done",
        finish_reason: "stop",
        evidence_paths: Array.isArray(req.context_paths) ? req.context_paths : [],
      });
    }, delay + 30));
  }

  function invoke(cmd, args) {
    args = args || {};
    try {
      switch (cmd) {
        case "get_startup_state": {
          var snap = buildVaultSnapshot(uiPrefs.last_file);
          var initialNote = snap.initial_file ? buildNotePayload(snap.initial_file) : null;
          return Promise.resolve({ prefs: Object.assign({}, uiPrefs), vault: snap, initial_note: initialNote });
        }
        case "save_ui_prefs": {
          if (args.prefs && typeof args.prefs === "object") {
            Object.assign(uiPrefs, args.prefs);
            try {
              if (args.prefs.theme) localStorage.setItem("skillweaver.theme", args.prefs.theme);
            } catch (_) {}
          }
          return Promise.resolve(Object.assign({}, uiPrefs));
        }
        case "set_window_zoom":
          if (typeof args.zoomPercent === "number") uiPrefs.zoom_percent = args.zoomPercent;
          return Promise.resolve(uiPrefs.zoom_percent);
        case "confirm_window_close":
        case "confirm_hide_to_tray":
          showDemoNotice();
          return Promise.resolve(null);
        case "cancel_window_close":
        case "ack_window_close_request":
          return Promise.resolve(null);
        case "get_launch_at_login":
          return Promise.resolve(false);
        case "set_launch_at_login":
          return Promise.resolve(false);
        case "get_update_environment":
          return Promise.resolve({
            is_installed: false,
            current_version: APP_VERSION,
            just_updated_to: null,
            has_active_mcp: false,
          });
        case "check_for_updates":
          return Promise.resolve({
            current_version: APP_VERSION,
            latest_version: APP_VERSION,
            update_available: false,
            is_installed: false,
            release_url: "https://github.com/KrXhian/skillweaver/releases",
            download_url: "https://skillweaver.ai/download/",
            has_active_mcp: false,
            published_at: null,
          });
        case "updater_download_update":
          return Promise.reject(new Error("Auto-update is available in the installed Windows desktop app."));
        case "updater_has_active_mcp":
          return Promise.resolve(false);
        case "updater_install_downloaded_update":
          return Promise.reject(new Error("Auto-update is available in the installed Windows desktop app."));
        case "install_update_and_restart":
          return Promise.reject(new Error("Auto-update is available in the Windows desktop app."));
        case "quit_app":
          return Promise.resolve(null);
        case "get_git_branch":
          return Promise.resolve("main");

        case "pick_folder_path":
          return Promise.resolve(null);
        case "open_folder":
          return Promise.resolve(buildVaultSnapshot(uiPrefs.last_file));
        case "create_default_notes_folder": {
          var starterRel = "Untitled.md";
          if (!notes.has(starterRel)) {
            notes.set(starterRel, { rel_path: starterRel, raw_md: "", modified_ms: Date.now() });
          }
          uiPrefs.last_file = starterRel;
          return Promise.resolve(buildVaultSnapshot(starterRel));
        }
        case "list_trashed_entries":
          return Promise.resolve(trashEntries.slice());
        case "read_trashed_entry_preview": {
          var te = trashEntries.find(function (t) { return t.id === args.trashId; });
          return Promise.resolve(te ? te.content : "");
        }
        case "restore_trashed_entry": {
          var rIdx = trashEntries.findIndex(function (t) { return t.id === args.trashId; });
          if (rIdx === -1) return Promise.reject(new Error("Trashed entry not found"));
          var tr = trashEntries.splice(rIdx, 1)[0];
          notes.set(tr.original_rel, { rel_path: tr.original_rel, raw_md: tr.content, modified_ms: Date.now() });
          graphGeneration += 1;
          return Promise.resolve({ restored_rel: tr.original_rel, is_dir: Boolean(tr.is_dir), renamed_due_to_conflict: false });
        }
        case "delete_trashed_entry_forever":
          trashEntries = trashEntries.filter(function (t) { return t.id !== args.trashId; });
          return Promise.resolve(null);
        case "count_folder_notes": {
          var prefix = normRel(args.relPath || "");
          var cnt = 0;
          notes.forEach(function (n) {
            if (!prefix || n.rel_path === prefix || n.rel_path.startsWith(prefix + "/")) cnt += 1;
          });
          return Promise.resolve(cnt);
        }
        case "save_recovery_snapshot": {
          var sRel = args.relPath || "Note.md";
          var sReason = args.reason || "";
          var sContent = String(args.content || "");
          var sTs = Date.now();
          var sFileName = sTs + "-" + String(nextSnapshotNum++) + "-demo.md";
          var sEntry = {
            file_name: sFileName,
            path: "demo://recovery/" + sFileName,
            vault_root: args.vaultRoot || DEMO_ROOT,
            rel_path: sRel,
            reason: sReason,
            saved_at_ms: sTs,
            bytes: sContent.length,
            content: sContent,
          };
          recoverySnapshots.unshift(sEntry);
          return Promise.resolve({
            path: sEntry.path,
            file_name: sEntry.file_name,
            rel_path: sEntry.rel_path,
            reason: sEntry.reason,
            saved_at_ms: sEntry.saved_at_ms,
            bytes: sEntry.bytes,
          });
        }
        case "list_recovery_snapshots": {
          var snapRoot = String(args.vaultRoot || DEMO_ROOT).toLowerCase();
          return Promise.resolve(
            recoverySnapshots
              .filter(function (s) {
                return String(s.vault_root || DEMO_ROOT).toLowerCase() === snapRoot;
              })
              .map(function (s) {
                return {
                  file_name: s.file_name,
                  rel_path: s.rel_path,
                  reason: s.reason,
                  saved_at_ms: s.saved_at_ms,
                  bytes: s.bytes,
                };
              })
          );
        }
        case "recover_recovery_snapshot_as_new_note": {
          var wantFile = args.fileName || args.file_name || "";
          var foundSnap = recoverySnapshots.find(function (s) {
            return s.file_name === wantFile;
          });
          if (!foundSnap) {
            return Promise.reject(new Error("Recovery copy not found"));
          }
          var origNorm = String(foundSnap.rel_path || "Recovered Note.md").replace(/\\/g, "/");
          var slashIdx = origNorm.lastIndexOf("/");
          var parentDir = slashIdx >= 0 ? origNorm.slice(0, slashIdx) : "";
          var baseFile = slashIdx >= 0 ? origNorm.slice(slashIdx + 1) : origNorm;
          var stem = baseFile.replace(/\.md$/i, "") || "Recovered Note";
          var candRel = "";
          for (var n = 1; n <= 1000; n++) {
            var candName = n === 1 ? stem + " (Conflict Copy).md" : stem + " (Conflict Copy " + n + ").md";
            var tryRel = parentDir ? parentDir + "/" + candName : candName;
            if (!notes.has(tryRel)) {
              candRel = tryRel;
              break;
            }
          }
          if (!candRel) candRel = stem + " (Conflict Copy " + Date.now() + ").md";
          notes.set(candRel, { rel_path: candRel, raw_md: foundSnap.content, mtime_ms: Date.now() });
          return Promise.resolve({ rel_path: candRel, vault: buildVaultSnapshot(candRel) });
        }
        case "save_recovery_draft": {
          var dId = args.draftId || args.draft_id || "";
          var rel = args.relPath || "";
          var nextDraft = {
            draft_id: dId,
            rel_path: rel,
            content: args.content || "",
            reason: args.reason || "",
            saved_at_ms: Date.now(),
          };
          var idx = recoveryDrafts.findIndex(function (d) {
            return d.rel_path === rel && (d.draft_id || "") === dId;
          });
          if (idx >= 0) recoveryDrafts[idx] = nextDraft;
          else recoveryDrafts.push(nextDraft);
          return Promise.resolve(null);
        }
        case "clear_recovery_draft": {
          var cId = args.draftId || args.draft_id || "";
          var cRel = args.relPath || "";
          recoveryDrafts = recoveryDrafts.filter(function (d) {
            if (d.rel_path !== cRel) return true;
            if (cId) return (d.draft_id || "") !== cId;
            return false;
          });
          return Promise.resolve(null);
        }
        case "list_recovery_drafts":
          return Promise.resolve(recoveryDrafts.slice());
        case "ai_resolve_tool_approval":
          return Promise.resolve(null);
        case "refresh_vault":
          return Promise.resolve(buildVaultSnapshot(uiPrefs.last_file));
        case "list_dir_children":
          return Promise.resolve([]);
        case "open_note":
          uiPrefs.last_file = normRel(args.relPath);
          return Promise.resolve(buildNotePayload(args.relPath));
        case "check_note_on_disk": {
          var checkRel = normRel(args.relPath);
          var checkNote = notes.get(checkRel);
          if (!checkNote) {
            return Promise.resolve({ exists: false, rel_path: checkRel, title: titleFromRel(checkRel), raw_md: null, blocks: null, backlinks: [], disk_hash: "", mtime_ms: null });
          }
          return Promise.resolve({
            exists: true,
            rel_path: checkNote.rel_path,
            title: titleFromRel(checkNote.rel_path),
            raw_md: checkNote.raw_md,
            blocks: parseMarkdown(checkNote.raw_md),
            backlinks: computeBacklinks(checkNote.rel_path),
            disk_hash: hashText(checkNote.raw_md),
            mtime_ms: checkNote.modified_ms,
          });
        }
        case "save_note_blocks": {
          var sbRel = normRel(args.relPath);
          var sbNote = notes.get(sbRel);
          var serialized = serializeMarkdown(args.blocks || []);
          if (!sbNote) {
            sbNote = { rel_path: sbRel, note_id: "note-" + hashText(sbRel).slice(0, 10), raw_md: serialized, modified_ms: Date.now() };
            notes.set(sbRel, sbNote);
          } else {
            sbNote.raw_md = serialized;
            sbNote.modified_ms = Date.now();
          }
          graphGeneration++;
          recordHistoryVersion(sbNote, serialized, "autosave");
          return Promise.resolve({
            raw_md: serialized,
            disk_hash: hashText(serialized),
            mtime_ms: sbNote.modified_ms,
            conflict: false,
            disk_deleted: false,
            disk_md: null,
          });
        }
        case "save_note_raw": {
          var srRel = normRel(args.relPath);
          var srNote = notes.get(srRel);
          var rawText = String(args.rawMd || "");
          if (!srNote) {
            srNote = { rel_path: srRel, note_id: "note-" + hashText(srRel).slice(0, 10), raw_md: rawText, modified_ms: Date.now() };
            notes.set(srRel, srNote);
          } else {
            srNote.raw_md = rawText;
            srNote.modified_ms = Date.now();
          }
          graphGeneration++;
          recordHistoryVersion(srNote, rawText, "autosave");
          return Promise.resolve({
            rel_path: srRel,
            raw_md: rawText,
            backlinks: computeBacklinks(srRel),
            disk_hash: hashText(rawText),
            mtime_ms: srNote.modified_ms,
            conflict: false,
            disk_deleted: false,
            disk_md: null,
          });
        }
        case "parse_raw_markdown":
          return Promise.resolve(parseMarkdown(args.rawMd || ""));
        case "serialize_blocks_to_md":
          return Promise.resolve(serializeMarkdown(args.blocks || []));
        case "create_note": {
          var cnRel = normRel(args.relPath || "Untitled.md");
          if (!/\.md$/i.test(cnRel)) cnRel += ".md";
          var initialMd = typeof args.initialMd === "string"
            ? args.initialMd
            : "# " + titleFromRel(cnRel) + "\n\n";
          if (!notes.has(cnRel)) {
            var newNote = { rel_path: cnRel, note_id: "note-" + hashText(cnRel).slice(0, 10), raw_md: initialMd, modified_ms: Date.now() };
            notes.set(cnRel, newNote);
            recordHistoryVersion(newNote, initialMd, "initial");
            graphGeneration++;
          }
          return Promise.resolve({ rel_path: cnRel, vault: buildVaultSnapshot(cnRel) });
        }
        case "create_folder": {
          var cfRel = normRel(args.relPath);
          if (cfRel) extraFolders.add(cfRel);
          return Promise.resolve(buildVaultSnapshot(uiPrefs.last_file));
        }
        case "rename_entry": {
          var oldRel = normRel(args.oldRel);
          var newRel = normRel(args.newRel);
          if (notes.has(oldRel)) {
            if (!/\.md$/i.test(newRel)) newRel += ".md";
            var moving = notes.get(oldRel);
            notes.delete(oldRel);
            moving.rel_path = newRel;
            moving.modified_ms = Date.now();
            notes.set(newRel, moving);
          } else if (extraFolders.has(oldRel)) {
            extraFolders.delete(oldRel);
            extraFolders.add(newRel);
            var toMove = [];
            notes.forEach(function (n) {
              if (n.rel_path.startsWith(oldRel + "/")) toMove.push(n);
            });
            toMove.forEach(function (n) {
              notes.delete(n.rel_path);
              n.rel_path = newRel + n.rel_path.slice(oldRel.length);
              notes.set(n.rel_path, n);
            });
          }
          graphGeneration++;
          return Promise.resolve({ new_rel: newRel, vault: buildVaultSnapshot(newRel), warnings: [] });
        }
        case "delete_entry": {
          var delRel = normRel(args.relPath);
          if (notes.has(delRel)) {
            var victim = notes.get(delRel);
            notes.delete(delRel);
            deletedNotes.unshift({
              note_id: victim.note_id,
              last_rel_path: victim.rel_path,
              deleted_ms: Date.now(),
              version_count: (historyByNoteId.get(victim.note_id) || []).length,
            });
          } else {
            extraFolders.delete(delRel);
            Array.from(notes.keys()).forEach(function (k) {
              if (k.startsWith(delRel + "/")) notes.delete(k);
            });
          }
          graphGeneration++;
          return Promise.resolve(buildVaultSnapshot(uiPrefs.last_file));
        }

        case "resolve_link": {
          var hitPath = resolveLinkTarget(args.target);
          return Promise.resolve(hitPath);
        }
        case "resolve_block_reference": {
          var refNotePath = resolveLinkTarget(args.target || args.relPath || "");
          if (!refNotePath || !notes.has(refNotePath)) return Promise.resolve(null);
          var refNote = notes.get(refNotePath);
          return Promise.resolve({
            rel_path: refNote.rel_path,
            title: titleFromRel(refNote.rel_path),
            anchor: args.anchor || null,
            content: refNote.raw_md.slice(0, 400),
            block_index: 0,
          });
        }
        case "get_backlinks":
          return Promise.resolve(computeBacklinks(args.relPath || uiPrefs.last_file || ""));
        case "search_vault":
          return Promise.resolve(searchVault(args.query));
        case "search_pages_quick": {
          var qq = String(args.query || "").trim().toLowerCase();
          var quick = [];
          notes.forEach(function (n) {
            var title = titleFromRel(n.rel_path);
            if (!qq || title.toLowerCase().includes(qq) || n.rel_path.toLowerCase().includes(qq)) {
              quick.push({
                rel_path: n.rel_path,
                title: title,
                link_target: stripMdExt(n.rel_path),
                folder: dirOf(n.rel_path),
              });
            }
          });
          return Promise.resolve(quick.slice(0, args.limit || 25));
        }

        case "get_vault_graph_binary":
          return Promise.resolve(null);
        case "get_vault_graph":
          return Promise.resolve(buildGraphPayload(args.knownGeneration));
        case "get_note_local_graph": {
          var fullG = buildGraphPayload(null);
          var gNodes = fullG.nodes || [];
          var gTriples = fullG.edge_triples || [];
          var targetNorm = normRel(args.relPath || "").toLowerCase();
          var targetStem = stripMdExt(targetNorm);
          var cIdx = gNodes.findIndex(function (n) {
            var rel = normRel(n.rel_path || "").toLowerCase();
            var nid = normRel(n.id || "").toLowerCase();
            return rel === targetNorm || nid === targetNorm || stripMdExt(nid) === targetStem;
          });
          if (cIdx === -1) {
            return Promise.resolve({
              generation: fullG.generation,
              center_id: args.relPath || "",
              nodes: [],
              edge_triples: [],
              communities: [],
              total_vault_nodes: gNodes.length,
              total_neighbor_count: 0,
              shown_neighbor_count: 0,
              truncated: false,
            });
          }
          var nbSet = new Set();
          for (var gi = 0; gi + 2 < gTriples.length; gi += 3) {
            if (gTriples[gi] === cIdx && gTriples[gi + 1] !== cIdx) nbSet.add(gTriples[gi + 1]);
            else if (gTriples[gi + 1] === cIdx && gTriples[gi] !== cIdx) nbSet.add(gTriples[gi]);
          }
          var nbs = Array.from(nbSet).sort(function (a, b) {
            return (gNodes[b].pagerank || 0) - (gNodes[a].pagerank || 0);
          });
          var maxNb = Math.max(1, Number(args.maxNeighbors) || 150);
          var trunc = nbs.length > maxNb;
          var kept = nbs.slice(0, maxNb);
          var idxMap = new Map();
          idxMap.set(cIdx, 0);
          var localNodes = [gNodes[cIdx]];
          kept.forEach(function (ri) {
            idxMap.set(ri, localNodes.length);
            localNodes.push(gNodes[ri]);
          });
          var localTriples = [];
          for (var gj = 0; gj + 2 < gTriples.length; gj += 3) {
            var ls = idxMap.get(gTriples[gj]);
            var lt = idxMap.get(gTriples[gj + 1]);
            if (ls !== undefined && lt !== undefined && ls !== lt) {
              localTriples.push(ls, lt, gTriples[gj + 2]);
            }
          }
          return Promise.resolve({
            generation: fullG.generation,
            center_id: gNodes[cIdx].id,
            nodes: localNodes,
            edge_triples: localTriples,
            communities: fullG.communities || [],
            total_vault_nodes: gNodes.length,
            total_neighbor_count: nbSet.size,
            shown_neighbor_count: kept.length,
            truncated: trunc,
          });
        }
        case "get_graph_layout_binary":
          return Promise.reject(new Error("Using client-side layout in web demo"));
        case "notify_graph_closed":
          return Promise.resolve(null);

        case "get_folder_overview": {
          var fRel = normRel(args.folderRel || "");
          var entries = [];
          var childDirs = new Set();
          notes.forEach(function (n) {
            var d = dirOf(n.rel_path);
            if (d === fRel) {
              entries.push({
                name: titleFromRel(n.rel_path),
                rel_path: n.rel_path,
                kind: "note",
                title: titleFromRel(n.rel_path),
                file_name: baseOf(n.rel_path),
                modified_ms: n.modified_ms,
                child_count: 0,
              });
            } else if (!fRel ? d.length > 0 : d.startsWith(fRel + "/")) {
              var rest = !fRel ? d : d.slice(fRel.length + 1);
              var seg = rest.split("/")[0];
              if (seg) childDirs.add(fRel ? fRel + "/" + seg : seg);
            }
          });
          childDirs.forEach(function (subRel) {
            var count = 0;
            notes.forEach(function (n) {
              if (n.rel_path.startsWith(subRel + "/")) count++;
            });
            entries.push({
              name: baseOf(subRel),
              rel_path: subRel,
              kind: "folder",
              title: null,
              file_name: baseOf(subRel),
              modified_ms: seedNow,
              child_count: count,
            });
          });
          return Promise.resolve({
            folder_rel: fRel,
            folder_name: fRel ? baseOf(fRel) : VAULT_NAME,
            props_rel_path: (fRel ? fRel + "/" : "") + ".skillweaver/frontmatter.yml",
            properties: folderProps.get(fRel) || [],
            templates: folderTemplates.get(fRel) || [],
            entries: entries,
          });
        }
        case "save_folder_properties": {
          var spRel = normRel(args.folderRel || "");
          folderProps.set(spRel, Array.isArray(args.properties) ? args.properties : []);
          return Promise.resolve(folderProps.get(spRel));
        }
        case "save_folder_template": {
          var stRel = normRel(args.folderRel || "");
          var tList = folderTemplates.get(stRel) || [];
          var tName = String(args.name || "Template").trim();
          var fName = args.fileName || (tName + ".md");
          var item = {
            file_name: fName,
            rel_path: (stRel ? stRel + "/" : "") + ".skillweaver/templates/" + fName,
            name: tName,
            description: String(args.description || ""),
            body: String(args.body || ""),
          };
          var existingIdx = tList.findIndex(function (x) { return x.file_name === fName; });
          if (existingIdx >= 0) tList[existingIdx] = item;
          else tList.push(item);
          folderTemplates.set(stRel, tList);
          return Promise.resolve(item);
        }
        case "delete_folder_template": {
          var dtRel = normRel(args.folderRel || "");
          var dtList = (folderTemplates.get(dtRel) || []).filter(function (x) { return x.file_name !== args.fileName; });
          folderTemplates.set(dtRel, dtList);
          return Promise.resolve(true);
        }
        case "create_note_from_template": {
          var tplFolder = normRel(args.folderRel || "");
          var tpl = (folderTemplates.get(tplFolder) || []).find(function (x) { return x.file_name === args.fileName; });
          var newTitle = args.title || (tpl ? tpl.name : "Untitled");
          var destRel = (tplFolder ? tplFolder + "/" : "") + newTitle + ".md";
          var body = tpl ? tpl.body : "# " + newTitle + "\n\n";
          notes.set(destRel, { rel_path: destRel, note_id: "note-" + hashText(destRel).slice(0, 10), raw_md: body, modified_ms: Date.now() });
          graphGeneration++;
          return Promise.resolve({ rel_path: destRel, vault: buildVaultSnapshot(destRel) });
        }

        case "history_get_settings":
          return Promise.resolve(Object.assign({}, historyConfig));
        case "history_update_settings":
          historyConfig.enabled = Boolean(args.enabled);
          historyConfig.share_in_git = Boolean(args.shareInGit);
          return Promise.resolve(Object.assign({}, historyConfig));
        case "history_preview_retention_limit":
          return Promise.resolve({
            max_versions: args.maxVersions == null ? null : Number(args.maxVersions),
            versions_to_delete: 0,
            notes_affected: 0,
            history_bytes: historyConfig.history_bytes || 0,
          });
        case "history_set_retention_limit":
          historyConfig.max_versions = args.maxVersions == null ? null : Number(args.maxVersions);
          historyConfig.retention_broken = false;
          historyConfig.warning = null;
          return Promise.resolve({
            config: Object.assign({}, historyConfig),
            deleted_versions: 0,
            notes_updated: 0,
          });
        case "history_list_note_versions": {
          var hrRel = normRel(args.relPath);
          var hrNote = notes.get(hrRel);
          var vers = hrNote ? (historyByNoteId.get(hrNote.note_id) || []) : [];
          return Promise.resolve({
            enabled: historyConfig.enabled,
            share_in_git: historyConfig.share_in_git,
            warning: null,
            note_id: hrNote ? hrNote.note_id : null,
            rel_path: hrRel,
            versions: vers.map(function (v) {
              return {
                record_id: v.record_id,
                kind: v.kind,
                timestamp_ms: v.timestamp_ms,
                byte_len: v.byte_len,
                content_hash: v.content_hash,
              };
            }),
          });
        }
        case "history_list_deleted_notes":
          return Promise.resolve(deletedNotes.slice());
        case "history_list_versions_by_id":
          return Promise.resolve((historyByNoteId.get(args.noteId) || []).map(function (v) {
            return { record_id: v.record_id, kind: v.kind, timestamp_ms: v.timestamp_ms, byte_len: v.byte_len, content_hash: v.content_hash };
          }));
        case "history_read_version": {
          var rvList = historyByNoteId.get(args.noteId) || [];
          var foundVer = rvList.find(function (v) { return v.record_id === args.recordId; });
          if (!foundVer) return Promise.reject(new Error("Revision not found"));
          return Promise.resolve({
            note_id: foundVer.note_id,
            record_id: foundVer.record_id,
            rel_path: foundVer.rel_path,
            raw_md: foundVer.raw_md,
            content_hash: foundVer.content_hash,
            timestamp_ms: foundVer.timestamp_ms,
          });
        }
        case "history_restore_version": {
          var rstList = historyByNoteId.get(args.noteId) || [];
          var rstVer = rstList.find(function (v) { return v.record_id === args.recordId; });
          if (!rstVer) return Promise.reject(new Error("Revision not found"));
          var targetRel = normRel(args.targetRelPath || rstVer.rel_path);
          notes.set(targetRel, { rel_path: targetRel, note_id: rstVer.note_id, raw_md: rstVer.raw_md, modified_ms: Date.now() });
          graphGeneration++;
          return Promise.resolve({
            rel_path: targetRel,
            raw_md: rstVer.raw_md,
            disk_hash: hashText(rstVer.raw_md),
            vault: buildVaultSnapshot(targetRel),
          });
        }
        case "history_record_external_reload":
          return Promise.resolve(null);
        case "history_purge_note": {
          var target = String(args.noteIdOrRel || "");
          var targetNoteId = null;
          if (historyByNoteId.has(target)) {
            targetNoteId = target;
          } else {
            var normTarget = normRel(target);
            var targetNote = notes.get(normTarget);
            if (targetNote && historyByNoteId.has(targetNote.note_id)) {
              targetNoteId = targetNote.note_id;
            } else {
              var delHit = deletedNotes.find(function (d) {
                return d.note_id === target || normRel(d.last_rel_path || "") === normTarget;
              });
              if (delHit) targetNoteId = delHit.note_id;
            }
          }
          if (!targetNoteId) {
            return Promise.resolve({ removed_packs: 0, removed_bytes: 0, warning: null });
          }
          var pList = historyByNoteId.get(targetNoteId) || [];
          var pBytes = pList.reduce(function (sum, v) { return sum + (Number(v.byte_len) || 0); }, 0);
          var hadPack = historyByNoteId.has(targetNoteId);
          historyByNoteId.delete(targetNoteId);
          for (var di = deletedNotes.length - 1; di >= 0; di--) {
            if (deletedNotes[di].note_id === targetNoteId) deletedNotes.splice(di, 1);
          }
          historyConfig.history_bytes = Math.max(0, (Number(historyConfig.history_bytes) || 0) - pBytes);
          return Promise.resolve({
            removed_packs: hadPack ? 1 : 0,
            removed_bytes: pBytes,
            warning: null,
          });
        }
        case "history_purge_vault": {
          var totalPacks = historyByNoteId.size;
          var totalBytes = 0;
          historyByNoteId.forEach(function (list) {
            for (var vi = 0; vi < list.length; vi++) {
              totalBytes += Number(list[vi].byte_len) || 0;
            }
          });
          historyByNoteId.clear();
          deletedNotes.length = 0;
          historyConfig.history_bytes = 0;
          return Promise.resolve({
            removed_packs: totalPacks,
            removed_bytes: totalBytes,
            warning: null,
          });
        }

        case "get_ai_prefs":
          return Promise.resolve(Object.assign({}, aiPrefs));
        case "save_ai_prefs":
          if (args.prefs && typeof args.prefs === "object") Object.assign(aiPrefs, args.prefs);
          return Promise.resolve(Object.assign({}, aiPrefs));
        case "get_cached_models":
          return Promise.resolve({
            "profile::demo-profile": {
              fetched_at_unix: Math.floor(Date.now() / 1000),
              models: [{ id: "frobbly-demo", label: "Frobbly Demo (Local)" }],
            },
          });
        case "ai_list_models":
          return Promise.resolve({
            fetched_at_unix: Math.floor(Date.now() / 1000),
            models: [{ id: "frobbly-demo", label: "Frobbly Demo (Local)" }],
          });
        case "ai_list_chats":
          return Promise.resolve(Array.from(chats.values()).map(function (c) {
            return {
              id: c.id,
              title: c.title,
              pinned: Boolean(c.pinned),
              updated_at: c.updated_at,
              message_count: (c.messages || []).length,
            };
          }));
        case "ai_load_chat":
          return Promise.resolve(chats.get(args.chatId) || null);
        case "ai_save_chat": {
          var sess = args.session || {};
          if (!sess.id) sess.id = "demo-chat-" + Date.now();
          sess.updated_at = Math.floor(Date.now() / 1000);
          chats.set(sess.id, sess);
          return Promise.resolve(sess);
        }
        case "ai_update_chat_meta": {
          var metaChat = chats.get(args.chatId);
          if (metaChat) {
            if (typeof args.title === "string") metaChat.title = args.title;
            if (typeof args.pinned === "boolean") metaChat.pinned = args.pinned;
            metaChat.updated_at = Math.floor(Date.now() / 1000);
          }
          return Promise.resolve(metaChat || null);
        }
        case "ai_delete_chat":
          chats.delete(args.chatId);
          return Promise.resolve(true);
        case "ai_list_skills":
          return Promise.resolve(listSkillEntries());
        case "ai_save_skill": {
          var skReq = args.request || {};
          var skSlug = String(skReq.slug || "custom-skill").trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-");
          var skEntry = {
            id: "demo-skill:" + skSlug,
            slug: skSlug,
            name: skReq.name || skSlug,
            description: skReq.description || "",
            scope: skReq.scope || "vault",
            rel_path: "skills/" + skSlug + "/SKILL.md",
            body: skReq.body || "",
          };
          skillsStore.set(skEntry.id, skEntry);
          return Promise.resolve(skEntry);
        }
        case "ai_delete_skill":
          skillsStore.delete(args.id || args.skillId || "");
          return Promise.resolve(true);
        case "ai_chat_stream":
          runDemoAiStream(args.request || {});
          return Promise.resolve(null);
        case "ai_cancel_stream":
          cancelDemoStream();
          return Promise.resolve(null);
        case "test_web_search":
          return Promise.resolve("Web search is disabled in the static browser demo.");

        case "terminal_start":
          setTimeout(function () {
            emitEvent("terminal-output", {
              stream: "stdout",
              text: "Skillweaver Web Demo: the interactive PowerShell terminal is available in the Windows desktop build.\nDownload: https://skillweaver.ai/download/",
            });
            emitEvent("terminal-prompt", { cwd: VAULT_ROOT });
          }, 40);
          return Promise.resolve({ cwd: VAULT_ROOT });
        case "terminal_run":
          setTimeout(function () {
            emitEvent("terminal-output", {
              stream: "stdout",
              text: "[web-demo] Command execution is disabled in the browser sandbox.\n",
            });
            emitEvent("terminal-prompt", { cwd: VAULT_ROOT });
          }, 30);
          return Promise.resolve(null);
        case "terminal_interrupt":
        case "terminal_set_cwd":
          return Promise.resolve(null);
        case "terminal_complete_path":
          return Promise.resolve([]);

        case "open_external_url":
          if (args.url && /^https?:\/\//i.test(args.url)) {
            window.open(args.url, "_blank", "noopener,noreferrer");
          }
          return Promise.resolve(null);
        case "read_image_data_url":
        case "save_pasted_image":
        case "fetch_remote_image":
          return Promise.reject(new Error("Local/remote asset loading is disabled in the web demo."));
        case "trash_unused_asset":
        case "restore_trashed_asset":
          return Promise.resolve(null);

        default:
          console.error("[Skillweaver Demo] Unknown command:", cmd, args);
          return Promise.resolve(null);
      }
    } catch (err) {
      return Promise.reject(err);
    }
  }

  var demoNoticeTimer = null;
  function showDemoNotice() {
    var existing = document.getElementById("sw-demo-notice");
    if (existing) existing.remove();
    var bar = document.createElement("div");
    bar.id = "sw-demo-notice";
    bar.setAttribute("role", "status");
    bar.style.cssText =
      "position:fixed;bottom:16px;left:50%;transform:translateX(-50%);z-index:9999;" +
      "display:flex;align-items:center;gap:10px;padding:9px 14px;border-radius:10px;" +
      "background:#111b2b;color:#f8fafc;border:1px solid rgba(255,255,255,0.18);" +
      "font:500 13px/1.3 -apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;" +
      "box-shadow:0 8px 24px rgba(0,0,0,0.28);";
    bar.innerHTML =
      '<span>This is a live demo. Get the real desktop app</span>' +
      '<a href="../download/" target="_top" style="color:#7dd3fc;font-weight:600;text-decoration:underline;">Download</a>';
    document.body.appendChild(bar);
    clearTimeout(demoNoticeTimer);
    demoNoticeTimer = setTimeout(function () {
      if (bar.parentNode) bar.remove();
    }, 4000);
  }

  var appWindow = {
    isMaximized: function () { return Promise.resolve(isMaximized); },
    isFullscreen: function () { return Promise.resolve(isFullscreen); },
    toggleMaximize: function () {
      isMaximized = !isMaximized;
      return Promise.resolve(null);
    },
    setFullscreen: function (next) {
      isFullscreen = Boolean(next);
      return Promise.resolve(null);
    },
    minimize: function () {
      showDemoNotice();
      return Promise.resolve(null);
    },
    close: function () {
      showDemoNotice();
      return Promise.resolve(null);
    },
    startDragging: function () { return Promise.resolve(null); },
    setBackgroundColor: function () { return Promise.resolve(null); },
    setZoom: function () { return Promise.resolve(null); },
    listen: function (eventName, handler) { return listen(eventName, handler); },
  };

  function listen(eventName, handler) {
    if (!eventListeners.has(eventName)) eventListeners.set(eventName, []);
    var arr = eventListeners.get(eventName);
    arr.push(handler);
    return Promise.resolve(function unlisten() {
      var idx = arr.indexOf(handler);
      if (idx >= 0) arr.splice(idx, 1);
    });
  }

  window.__TAURI__ = {
    core: { invoke: invoke },
    event: { listen: listen },
    window: { getCurrentWindow: function () { return appWindow; } },
  };

  // Sync site theme messages cleanly without adding any buttons inside the app chrome (F23).
  if (IS_EMBED) {
    document.addEventListener("DOMContentLoaded", function () {
      document.documentElement.classList.add("sw-web-demo-embed");
    });

    window.addEventListener("message", function (e) {
      if (e.origin !== window.location.origin) return;
      if (!e.data || e.data.type !== "sw-site-theme") return;
      var isDark = e.data.theme === "dark";
      var stop = isDark ? "2" : "0";
      var targetTheme = isDark ? "night" : "morning";
      uiPrefs.theme = targetTheme;
      var label = document.querySelector('.tod-label[data-tod-label="' + stop + '"]');
      if (label) {
        label.click();
      } else {
        document.documentElement.setAttribute("data-time", targetTheme);
      }
    });
  }
})();
