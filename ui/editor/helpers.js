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


import {
  domToInlineMarkdown,
  inlineMarkdownToHtml,
  isValidColorName,
} from "../inline.js";

export const COLOR_OPTIONS = [
  { id: "default", label: "Default" },
  { id: "gray", label: "Gray" },
  { id: "brown", label: "Brown" },
  { id: "orange", label: "Orange" },
  { id: "yellow", label: "Yellow" },
  { id: "green", label: "Green" },
  { id: "blue", label: "Blue" },
  { id: "purple", label: "Purple" },
  { id: "pink", label: "Pink" },
  { id: "red", label: "Red" },
];

export const LAST_COLOR_STORAGE_KEY = "skillweaver.lastColor";

export const TABLE_COL_GRIP_SVG =
  '<svg viewBox="0 0 14 8" width="14" height="8" fill="currentColor" aria-hidden="true">' +
  '<circle cx="3" cy="2.2" r="1"/><circle cx="7" cy="2.2" r="1"/><circle cx="11" cy="2.2" r="1"/>' +
  '<circle cx="3" cy="5.8" r="1"/><circle cx="7" cy="5.8" r="1"/><circle cx="11" cy="5.8" r="1"/>' +
  "</svg>";

export const TABLE_ROW_GRIP_SVG =
  '<svg viewBox="0 0 8 14" width="8" height="14" fill="currentColor" aria-hidden="true">' +
  '<circle cx="2.2" cy="3" r="1"/><circle cx="5.8" cy="3" r="1"/>' +
  '<circle cx="2.2" cy="7" r="1"/><circle cx="5.8" cy="7" r="1"/>' +
  '<circle cx="2.2" cy="11" r="1"/><circle cx="5.8" cy="11" r="1"/>' +
  "</svg>";

export const TABLE_SVG_WRAP =
  '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">';

export const TABLE_MENU_ICONS = {
  alignLeft: `${TABLE_SVG_WRAP}<path d="M2.5 4h11M2.5 8h7M2.5 12h9"/></svg>`,
  alignCenter: `${TABLE_SVG_WRAP}<path d="M2.5 4h11M4.5 8h7M3.5 12h9"/></svg>`,
  alignRight: `${TABLE_SVG_WRAP}<path d="M2.5 4h11M6.5 8h7M4.5 12h9"/></svg>`,
  alignAuto: `${TABLE_SVG_WRAP}<path d="M2.5 4h11M2.5 8h11M2.5 12h11"/></svg>`,
  insertLeft: `${TABLE_SVG_WRAP}<path d="M12.5 2.5v11M9.5 8H3m0 0 2.5-2.5M3 8l2.5 2.5"/></svg>`,
  insertRight: `${TABLE_SVG_WRAP}<path d="M3.5 2.5v11M6.5 8H13m0 0-2.5-2.5M13 8l-2.5 2.5"/></svg>`,
  insertAbove: `${TABLE_SVG_WRAP}<path d="M2.5 12.5h11M8 9.5V3m0 0L5.5 5.5M8 3l2.5 2.5"/></svg>`,
  insertBelow: `${TABLE_SVG_WRAP}<path d="M2.5 3.5h11M8 6.5V13m0 0-2.5-2.5M8 13l2.5-2.5"/></svg>`,
  moveLeft: `${TABLE_SVG_WRAP}<path d="M13 8H3m0 0 3.5-3.5M3 8l3.5 3.5"/></svg>`,
  moveRight: `${TABLE_SVG_WRAP}<path d="M3 8h10m0 0-3.5-3.5M13 8l-3.5 3.5"/></svg>`,
  moveUp: `${TABLE_SVG_WRAP}<path d="M8 13V3m0 0L4.5 6.5M8 3l3.5 3.5"/></svg>`,
  moveDown: `${TABLE_SVG_WRAP}<path d="M8 3v10m0 0-3.5-3.5M8 13l3.5-3.5"/></svg>`,
  duplicate: `${TABLE_SVG_WRAP}<rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M3 10.5H2.8A1.3 1.3 0 0 1 1.5 9.2V2.8A1.3 1.3 0 0 1 2.8 1.5h6.4a1.3 1.3 0 0 1 1.3 1.3V3"/></svg>`,
  autoFit: `${TABLE_SVG_WRAP}<path d="M2 3v10M14 3v10M5.5 8h5M6.5 6 4.5 8l2 2M9.5 6l2 2-2 2"/></svg>`,
  resetWidth: `${TABLE_SVG_WRAP}<path d="M3 8a5 5 0 1 0 1.4-3.5L3 6"/><path d="M3 2.8V6h3.2"/></svg>`,
  clear: `${TABLE_SVG_WRAP}<circle cx="8" cy="8" r="5.5"/><path d="m6 6 4 4m0-4-4 4"/></svg>`,
  delete: `${TABLE_SVG_WRAP}<path d="M2.5 4.5h11M6 4.5V3a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v1.5M4.5 4.5l.6 8.2a1 1 0 0 0 1 .9h3.8a1 1 0 0 0 1-.9l.6-8.2"/></svg>`,
};

export function loadLastUsedColor() {
  try {
    const raw = localStorage.getItem(LAST_COLOR_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (
        parsed &&
        (parsed.kind === "text" || parsed.kind === "bg") &&
        isValidColorName(parsed.value)
      ) {
        return parsed;
      }
    }
  } catch {
    // Ignore storage error
  }
  return { kind: "bg", value: "yellow" };
}

export function getColorDisplayLabel(kind, value) {
  const opt = COLOR_OPTIONS.find((o) => o.id === value);
  const name = opt ? opt.label : "Default";
  return kind === "text" ? `${name} text` : `${name} background`;
}

export function createInlineColorSpan(color, bg) {
  const span = document.createElement("span");
  updateInlineColorSpanAttrs(span, color, bg);
  return span;
}

export function updateInlineColorSpanAttrs(span, color, bg) {
  const c = isValidColorName(color) ? color : "";
  const b = isValidColorName(bg) ? bg : "";
  span.className = `sw-inline-color${c ? ` sw-color-${c}` : ""}${b ? ` sw-bg-${b}` : ""}`;
  if (c) span.dataset.color = c;
  else delete span.dataset.color;
  if (b) span.dataset.bg = b;
  else delete span.dataset.bg;
}

export const CODE_LANGUAGES = [
  "text",
  ...[
    "bash",
    "c",
    "cpp",
    "csharp",
    "css",
    "diff",
    "docker",
    "go",
    "html",
    "java",
    "javascript",
    "json",
    "markdown",
    "mermaid",
    "powershell",
    "python",
    "rust",
    "sql",
    "toml",
    "typescript",
    "yaml",
  ],
];

export const CODE_LANG_ALIASES = {
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  ts: "typescript",
  tsx: "typescript",
  py: "python",
  rs: "rust",
  sh: "bash",
  shell: "bash",
  zsh: "bash",
  ps1: "powershell",
  pwsh: "powershell",
  cs: "csharp",
  "c#": "csharp",
  "c++": "cpp",
  cxx: "cpp",
  hpp: "cpp",
  h: "c",
  yml: "yaml",
  md: "markdown",
  mmd: "mermaid",
  dockerfile: "docker",
  htm: "html",
};

export function normalizeCodeLangAlias(raw) {
  const key = String(raw || "").trim().toLowerCase();
  if (!key) return "";
  if (CODE_LANGUAGES.includes(key)) return key;
  return CODE_LANG_ALIASES[key] || "";
}

export function detectCodeLanguage(source) {
  const raw = String(source || "").slice(0, 1500);
  const trimmed = raw.trim();
  if (trimmed.length < 6) return "";

  if (/^(?:diff --git |@@ -\d+,\d+ \+\d+,\d+ @@|--- a\/|\+\+\+ b\/)/m.test(raw)) {
    return "diff";
  }

  if (
    /^\s*(?:FROM\s+[\w./:-]+(?:\s+AS\s+\w+)?\s*$|RUN\s+\S|CMD\s+\[|ENTRYPOINT\s+\[|WORKDIR\s+\/|COPY\s+\S+\s+\S+|EXPOSE\s+\d+)/m.test(
      raw
    )
  ) {
    return "docker";
  }

  if (
    /^(?:graph|flowchart)\s+(?:TD|TB|BT|RL|LR)\b/m.test(raw) ||
    /^(?:sequenceDiagram|classDiagram|stateDiagram(?:-v2)?|erDiagram|gantt|pie\b|mindmap|gitGraph|journey|quadrantChart)\b/m.test(
      raw
    )
  ) {
    return "mermaid";
  }

  if (
    ((trimmed.startsWith("{") && trimmed.endsWith("}")) ||
      (trimmed.startsWith("[") && trimmed.endsWith("]"))) &&
    trimmed.includes('"')
  ) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed !== null && typeof parsed === "object") {
        return "json";
      }
    } catch {
      // Not valid JSON
    }
  }

  if (
    /^\s*<!DOCTYPE\s+html/i.test(trimmed) ||
    /<(?:html|head|body|div|span|section|main|header|footer|button|input|script|style|table|form|ul|ol|li|h[1-6]|p|a)\b[^>]*>/i.test(
      raw
    )
  ) {
    return "html";
  }

  if (
    /^\s*(?:SELECT\s+(?:\*|DISTINCT\b|[a-zA-Z_"`[]+\s*(?:,|\bFROM\b|\())|INSERT\s+INTO\s+\S+|UPDATE\s+\S+\s+SET\b|DELETE\s+FROM\s+\S+|CREATE\s+(?:TABLE|VIEW|INDEX|DATABASE|OR\s+REPLACE)\b|ALTER\s+TABLE\b|DROP\s+(?:TABLE|VIEW|INDEX|DATABASE)\b|WITH\s+[a-zA-Z_]\w*\s+AS\s*\()/im.test(
      raw
    )
  ) {
    return "sql";
  }

  if (
    /\b(?:fn\s+[a-z_]\w*\s*\(|let\s+mut\s+\w+|impl(?:<[^>]+>)?\s+\w+|pub\s+(?:fn|struct|enum|mod|trait|use)\b|use\s+[a-z_]\w*::|#\[derive\(|println!\s*\(|eprintln!\s*\()/m.test(
      raw
    )
  ) {
    return "rust";
  }

  if (
    /^\s*(?:def\s+[a-zA-Z_]\w*\s*\([^)]*\)\s*:|class\s+[a-zA-Z_]\w*(?:\([^)]*\))?\s*:|from\s+[a-zA-Z_][\w.]*\s+import\s+|if\s+__name__\s*==\s*['"]__main__['"]\s*:|elif\s+[^:]+:\s*$)/m.test(
      raw
    ) ||
    (/^\s*import\s+[a-zA-Z_]\w*(?:\s+as\s+\w+)?\s*$/m.test(raw) && !raw.includes(";"))
  ) {
    return "python";
  }

  if (
    /^\s*(?:package\s+[a-z_]\w*\s*$|func\s+(?:\([^)]+\)\s*)?[a-zA-Z_]\w*\s*\(|import\s+\(\s*$|fmt\.(?:Println|Printf|Sprintf)\()/m.test(
      raw
    ) ||
    (/:=\s*\S+/.test(raw) && /\b(?:func|go|chan|defer)\b/.test(raw))
  ) {
    return "go";
  }

  if (
    /^\s*(?:Get-|Set-|New-|Remove-|Write-Host\b|Write-Output\b|Select-String\b|ForEach-Object\b|\$[a-zA-Z_]\w*\s*=|\$(?:env|PSVersionTable):)/m.test(
      raw
    )
  ) {
    return "powershell";
  }

  if (
    /^\s*(?:#!\/(?:usr\/bin\/env\s+)?(?:ba)?sh\b|(?:export|chmod|chown|mkdir|rm\s+-rf|grep|awk|sed|curl|git|npm|cargo|docker)\s+\S+)/m.test(
      raw
    )
  ) {
    return "bash";
  }

  if (
    /^\s*(?:using\s+System(?:\.\w+)*;|namespace\s+[\w.]+\s*\{?|public\s+(?:class|interface|record|static\s+void\s+Main)\b|Console\.Write(?:Line)?\()/m.test(
      raw
    )
  ) {
    return "csharp";
  }

  if (
    /^\s*(?:package\s+[\w.]+;|import\s+java\.|public\s+class\s+\w+|System\.out\.print(?:ln)?\(|public\s+static\s+void\s+main\s*\()/m.test(
      raw
    )
  ) {
    return "java";
  }

  if (
    /^\s*#include\s*<(?:iostream|vector|string|map|unordered_map|memory|algorithm)>/m.test(raw) ||
    /\bstd::(?:cout|cin|string|vector|unique_ptr|shared_ptr|move)\b/.test(raw)
  ) {
    return "cpp";
  }

  if (
    /^\s*#include\s*<(?:stdio|stdlib|string|stdint|stdbool)\.h>/m.test(raw) ||
    /\b(?:printf|malloc|calloc|sizeof)\s*\([^)]*\)\s*;/.test(raw)
  ) {
    return "c";
  }

  if (
    /\b(?:interface\s+[A-Z]\w*\s*\{|type\s+[A-Z]\w*\s*=|:\s*(?:string|number|boolean|unknown|never|void|Record<|Promise<)\b|as\s+(?:const|string|number)\b)/.test(
      raw
    )
  ) {
    return "typescript";
  }

  if (
    /\b(?:const|let|var)\s+[a-zA-Z_$][\w$]*\s*=/.test(raw) ||
    /^\s*(?:import\s+.*?\s+from\s+['"]|export\s+(?:default\s+|async\s+)?(?:function|const|class)|function\s+[a-zA-Z_$][\w$]*\s*\(|async\s+function\b)/m.test(
      raw
    ) ||
    /=>\s*\{|console\.(?:log|error|warn)\(/.test(raw)
  ) {
    return "javascript";
  }

  if (
    /^\s*(?:@(?:media|keyframes|import|layer)\b|[.#]?[a-zA-Z_-][\w-]*(?:\s*,\s*[.#]?[a-zA-Z_-][\w-]*)*\s*\{[^}]*:[^{};]+;)/m.test(
      raw
    )
  ) {
    return "css";
  }

  if (
    /^\s*\[[a-zA-Z0-9_.-]+\]\s*$/m.test(raw) &&
    /^\s*[a-zA-Z0-9_-]+\s*=\s*(?:"[^"]*"|\d+|true|false|\[)/m.test(raw)
  ) {
    return "toml";
  }

  if (!raw.includes("{") && !raw.includes(";")) {
    const yamlLines = raw.split(/\r?\n/).filter((line) => /^\s*(?:-\s+)?[a-zA-Z0-9_.-]+:\s*(?:\S.*)?$/.test(line));
    if (yamlLines.length >= 2) {
      return "yaml";
    }
  }

  return "";
}

export const SLASH_ITEMS = [
  { id: "ai", label: "Ask Frobbly", hint: "Write or edit inline with Frobbly (/ai)" },
  { id: "paragraph", label: "Text", hint: "Plain text block" },
  { id: "h1", label: "Heading 1", hint: "# Collapsible header" },
  { id: "h2", label: "Heading 2", hint: "## Collapsible header" },
  { id: "h3", label: "Heading 3", hint: "### Collapsible header" },
  { id: "h4", label: "Heading 4", hint: "#### Collapsible header" },
  { id: "h5", label: "Heading 5", hint: "##### Collapsible header" },
  { id: "bullet_list", label: "Bullet List", hint: "- List item" },
  { id: "numbered_list", label: "Numbered List", hint: "1. List item" },
  { id: "todo", label: "To-do Checklist", hint: "- [ ] Task checkbox" },
  { id: "quote", label: "Quote", hint: "> Blockquote" },
  { id: "callout", label: "Callout", hint: "Note, tip, or warning box (/callout)" },
  { id: "divider", label: "Divider", hint: "--- Horizontal rule" },
  { id: "code", label: "Code Block", hint: "``` Fenced code" },
  { id: "mermaid", label: "Mermaid Diagram", hint: "Flowchart, sequence, ER diagram (/mermaid)" },
  { id: "math", label: "Math Block", hint: "$$ LaTeX equation" },
  { id: "table", label: "Table", hint: "/table or | A | B |" },
  { id: "frontmatter", label: "Properties (YAML)", hint: "/properties or /frontmatter" },
];

export const INDENT_STEP_PX = 26;
export const LIST_INDENT_STEP_PX = 28;

export function supportsBlockIndent(block) {
  if (!block) return false;
  return (
    block.type === "paragraph" ||
    block.type === "bullet_list" ||
    block.type === "numbered_list" ||
    block.type === "todo" ||
    block.type === "quote" ||
    block.type === "code" ||
    block.type === "math" ||
    block.type === "image"
  );
}

export function computeMaxListIndentAt(blocks, insertIdx, dragIdxSet = null) {
  if (!Array.isArray(blocks) || insertIdx <= 0) return 0;
  for (let i = Math.min(insertIdx - 1, blocks.length - 1); i >= 0; i--) {
    if (dragIdxSet?.has(i)) continue;
    const prev = blocks[i];
    if (!prev) return 0;
    if (
      prev.type === "bullet_list" ||
      prev.type === "numbered_list" ||
      prev.type === "todo"
    ) {
      return Math.min(12, Math.max(0, Number(prev.indent) || 0) + 2);
    }
    if (supportsBlockIndent(prev) && (Number(prev.indent) || 0) > 0) {
      return Math.min(12, Number(prev.indent) || 0);
    }
    return 0;
  }
  return 0;
}

export function getSubtreeIndices(blocks, depths, parentIdx) {
  if (!Array.isArray(blocks) || parentIdx < 0 || parentIdx >= blocks.length) {
    return [];
  }
  const parent = blocks[parentIdx];
  if (!parent) return [];
  const indices = [parentIdx];
  const parentDepth = Number(depths?.[parentIdx]) || 0;
  const parentIndent = Math.max(0, Number(parent.indent) || 0);

  if (parent.type === "heading") {
    for (let i = parentIdx + 1; i < blocks.length; i++) {
      if ((Number(depths?.[i]) || 0) > parentDepth) {
        indices.push(i);
      } else {
        break;
      }
    }
    return indices;
  }

  if (
    parent.type === "bullet_list" ||
    parent.type === "numbered_list" ||
    parent.type === "todo"
  ) {
    for (let i = parentIdx + 1; i < blocks.length; i++) {
      const b = blocks[i];
      if (!b || (Number(depths?.[i]) || 0) < parentDepth || b.type === "heading") {
        break;
      }
      const childIndent = Math.max(0, Number(b.indent) || 0);
      if (childIndent <= parentIndent) {
        break;
      }
      indices.push(i);
    }
  }

  return indices;
}

let localIdSeq = 1;
export function genBlockId() {
  localIdSeq += 1;
  return `blk-${Date.now().toString(36)}-${localIdSeq}`;
}

export function cloneBlock(b) {
  if (!b) return b;
  if (b.type === "table") {
    return {
      ...b,
      alignments: Array.isArray(b.alignments) ? b.alignments.slice() : [],
      col_widths: Array.isArray(b.col_widths) ? b.col_widths.slice() : [],
      rows: Array.isArray(b.rows) ? b.rows.map((r) => (Array.isArray(r) ? r.slice() : [])) : [],
    };
  }
  return { ...b };
}

export function cloneBlocks(blocks) {
  return blocks.map(cloneBlock);
}

export function findClosingBackticks(str, start, tickLen) {
  let search = start;
  while (search < str.length) {
    if (str[search] === "`") {
      const cStart = search;
      while (search < str.length && str[search] === "`") search += 1;
      if (search - cStart === tickLen) return search;
    } else {
      search += 1;
    }
  }
  return -1;
}

export function containsUnescapedPipe(s) {
  let i = 0;
  while (i < s.length) {
    if (s[i] === "\\" && i + 1 < s.length) {
      i += 2;
      continue;
    }
    if (s[i] === "`") {
      const tStart = i;
      while (i < s.length && s[i] === "`") i += 1;
      const closeEnd = findClosingBackticks(s, i, i - tStart);
      if (closeEnd !== -1) i = closeEnd;
      continue;
    }
    if (s[i] === "[" && s[i + 1] === "[") {
      const closeRel = s.indexOf("]]", i + 2);
      if (closeRel !== -1) {
        i = closeRel + 2;
        continue;
      }
    }
    if (s[i] === "|") return true;
    i += 1;
  }
  return false;
}

export function replaceBrOutsideCode(s) {
  let out = "";
  let i = 0;
  while (i < s.length) {
    if (s[i] === "`") {
      const tStart = i;
      while (i < s.length && s[i] === "`") i += 1;
      const closeEnd = findClosingBackticks(s, i, i - tStart);
      if (closeEnd !== -1) {
        out += s.slice(tStart, closeEnd);
        i = closeEnd;
      } else {
        out += s.slice(tStart, i);
      }
      continue;
    }
    if (s[i] === "<") {
      const sub6 = s.slice(i, i + 6).toLowerCase();
      if (sub6.startsWith("<br/>")) {
        out += "\n";
        i += 5;
        continue;
      }
      if (sub6 === "<br />") {
        out += "\n";
        i += 6;
        continue;
      }
      if (s.slice(i, i + 4).toLowerCase() === "<br>") {
        out += "\n";
        i += 4;
        continue;
      }
    }
    out += s[i];
    i += 1;
  }
  return out;
}

export function genAnchorBlockId(existingBlocks) {
  const used = new Set(existingBlocks.map((b) => b.block_id).filter(Boolean));
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  for (let attempt = 0; attempt < 32; attempt++) {
    let id = "";
    for (let i = 0; i < 6; i++) {
      id += chars[Math.floor(Math.random() * chars.length)];
    }
    if (!used.has(id)) return id;
  }
  return Date.now().toString(36).slice(-6);
}

export function extractClipboardImage(dataTransfer) {
  if (!dataTransfer) return null;
  if (dataTransfer.items) {
    for (const item of dataTransfer.items) {
      if (item.kind === "file" && item.type.startsWith("image/")) {
        const file = item.getAsFile();
        if (file) return file;
      }
    }
  }
  if (dataTransfer.files) {
    for (const file of dataTransfer.files) {
      if (file.type?.startsWith("image/") || /\.(png|jpe?g|gif|webp|bmp)$/i.test(file.name || "")) {
        return file;
      }
    }
  }
  return null;
}

export function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(reader.error || new Error("Failed to read image"));
    reader.readAsDataURL(file);
  });
}

export function insertPastedInlineMarkdown(targetEl, plain, pageLookup) {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return;
  const range = sel.getRangeAt(0);
  if (!targetEl.contains(range.startContainer)) return;

  const normalized = String(plain || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  range.deleteContents();

  const anchorEl =
    range.startContainer.nodeType === Node.ELEMENT_NODE
      ? range.startContainer
      : range.startContainer.parentElement;
  if (anchorEl?.closest("code")) {
    const tn = document.createTextNode(normalized);
    range.insertNode(tn);
    range.setStartAfter(tn);
    range.collapse(true);
    sel.removeAllRanges();
    sel.addRange(range);
    return;
  }

  const tpl = document.createElement("template");
  tpl.innerHTML = inlineMarkdownToHtml(normalized, pageLookup);
  const frag = tpl.content;
  const lastNode = frag.lastChild;
  if (!lastNode) return;

  let trailing = null;
  if (lastNode.nodeType === Node.ELEMENT_NODE && lastNode.tagName !== "BR") {
    trailing = document.createTextNode("\u200B");
    frag.appendChild(trailing);
  }

  range.insertNode(frag);
  const nextRange = document.createRange();
  if (trailing) {
    nextRange.setStart(trailing, 1);
  } else {
    nextRange.setStartAfter(lastNode);
  }
  nextRange.collapse(true);
  sel.removeAllRanges();
  sel.addRange(nextRange);
}

function cleanTextLength(str) {
  if (!str) return 0;
  return str.includes("\u200B") ? str.replace(/\u200B/g, "").length : str.length;
}

export function gcBitAdd(bit, index, delta) {
  for (let i = index + 1; i < bit.length; i += i & -i) {
    bit[i] += delta;
  }
}

export function gcBitPrefixSum(bit, count) {
  let sum = 0;
  for (let i = count; i > 0; i -= i & -i) {
    sum += bit[i];
  }
  return sum;
}

export function gcBitFindIndex(bit, count, targetOffset) {
  const n = Math.max(0, count | 0);
  if (n === 0) return { index: 0, chunkStart: 0 };
  const target = Math.max(0, Number(targetOffset) || 0);
  let idx = 0;
  let acc = 0;
  let step = 1;
  while ((step << 1) <= n) step <<= 1;
  while (step > 0) {
    const next = idx + step;
    if (next <= n && acc + bit[next] <= target) {
      idx = next;
      acc += bit[next];
    }
    step >>= 1;
  }
  if (idx >= n) {
    idx = n - 1;
    return { index: idx, chunkStart: gcBitPrefixSum(bit, idx) };
  }
  return { index: idx, chunkStart: acc };
}

function resolveGiantPointByOffset(root, target) {
  if (!root?.classList?.contains("is-giant-block")) return null;
  const gc = root._swGiantChunks;
  if (!gc?.bit || !Array.isArray(gc.chunks) || gc.chunks.length === 0) return null;
  if (!root.childNodes || root.childNodes.length !== gc.chunks.length) return null;
  const { index, chunkStart } = gcBitFindIndex(gc.bit, gc.chunks.length, target);
  const chunk = gc.chunks[index];
  if (!chunk || !chunk.childNodes || chunk.childNodes.length !== 1) return null;
  const textNode = chunk.firstChild;
  if (!textNode || textNode.nodeType !== 3) return null;
  const val = textNode.nodeValue || "";
  return { node: textNode, offset: mapCleanOffsetToDom(val, Math.max(0, target - chunkStart)) };
}

export function resolvePointOffsetInText(root, container, offset, fallbackRange = null) {
  if (!root || !container || !root.contains(container)) return null;
  if (root.classList?.contains("is-giant-block") && root.childNodes.length > 0) {
    const children = root.childNodes;
    const gc = root._swGiantChunks;
    const hasBit = Boolean(gc?.bit && gc.chunks.length === children.length);
    if (container === root) {
      const limit = Math.min(offset, children.length);
      if (hasBit) {
        return gcBitPrefixSum(gc.bit, limit);
      }
      let sum = 0;
      for (let i = 0; i < limit; i++) {
        sum += cleanTextLength(children[i].textContent || "");
      }
      return sum;
    }
    let targetChild = container;
    while (targetChild && targetChild.parentNode !== root) {
      targetChild = targetChild.parentNode;
    }
    if (targetChild) {
      let prefixLen = 0;
      const cIdx = targetChild._swChunkIdx;
      if (hasBit && typeof cIdx === "number" && gc.chunks[cIdx] === targetChild) {
        prefixLen = gcBitPrefixSum(gc.bit, cIdx);
      } else {
        for (let i = 0; i < children.length; i++) {
          const ch = children[i];
          if (ch === targetChild) break;
          prefixLen += cleanTextLength(ch.textContent || "");
        }
      }
      if (
        container.nodeType === Node.TEXT_NODE &&
        container.parentNode === targetChild &&
        targetChild.childNodes.length === 1
      ) {
        const val = container.nodeValue || "";
        return prefixLen + cleanTextLength(val.slice(0, offset));
      }
      const localPre = fallbackRange ? fallbackRange.cloneRange() : document.createRange();
      localPre.selectNodeContents(targetChild);
      localPre.setEnd(container, offset);
      return prefixLen + cleanTextLength(localPre.toString());
    }
  }
  const pre = fallbackRange ? fallbackRange.cloneRange() : document.createRange();
  pre.selectNodeContents(root);
  pre.setEnd(container, offset);
  return cleanTextLength(pre.toString());
}

export function getCaretOffsetInText(root) {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return 0;
  const range = sel.getRangeAt(0);
  if (!root.contains(range.startContainer)) return 0;
  return resolvePointOffsetInText(root, range.startContainer, range.startOffset, range) ?? 0;
}

export function getSelectionCharOffsets(root) {
  if (!root) return null;
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  const anchorNode = sel.anchorNode || range.startContainer;
  const anchorDomOff = sel.anchorNode ? sel.anchorOffset : range.startOffset;
  const focusNode = sel.focusNode || range.endContainer;
  const focusDomOff = sel.focusNode ? sel.focusOffset : range.endOffset;
  if (!root.contains(anchorNode) || !root.contains(focusNode)) return null;
  const anchor = resolvePointOffsetInText(root, anchorNode, anchorDomOff, null);
  const focus =
    anchorNode === focusNode && anchorDomOff === focusDomOff
      ? anchor
      : resolvePointOffsetInText(root, focusNode, focusDomOff, null);
  if (anchor === null || focus === null) return null;
  return {
    anchor,
    focus,
    start: Math.min(anchor, focus),
    end: Math.max(anchor, focus),
  };
}

export function getTotalTextLength(root) {
  return (root.textContent || "").replace(/\u200B/g, "").length;
}

export function editableSelectionCoversAll(editable) {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return false;
  const range = sel.getRangeAt(0);
  const host = range.commonAncestorContainer;
  if (host !== editable && !editable.contains(host)) return false;
  const full = document.createRange();
  full.selectNodeContents(editable);
  return (
    range.compareBoundaryPoints(Range.START_TO_START, full) <= 0 &&
    range.compareBoundaryPoints(Range.END_TO_END, full) >= 0
  );
}

export function freshClipboardBlocks(blocks) {
  return blocks.map((block) => {
    const copy = cloneBlock(block);
    copy.id = genBlockId();
    delete copy.block_id;
    return copy;
  });
}

export function tauriInvoke(cmd, args = {}) {
  const invoke = window.__TAURI__?.core?.invoke;
  if (!invoke) return Promise.reject(new Error("Tauri runtime API is unavailable"));
  return invoke(cmd, args);
}

export function setCaretAtEdge(el, atEnd, preventScroll = false) {
  el.focus(preventScroll ? { preventScroll: true } : undefined);
  const sel = window.getSelection();
  const range = document.createRange();
  range.selectNodeContents(el);
  range.collapse(!atEnd);
  sel.removeAllRanges();
  sel.addRange(range);
}

export function setCaretAtCharOffset(root, targetOffset, preventScroll = false) {
  root.focus(preventScroll ? { preventScroll: true } : undefined);
  const sel = window.getSelection();
  const range = document.createRange();
  const fastPt = resolveGiantPointByOffset(root, Math.max(0, targetOffset));
  if (fastPt) {
    range.setStart(fastPt.node, fastPt.offset);
    range.collapse(true);
    sel.removeAllRanges();
    sel.addRange(range);
    return;
  }
  let remaining = Math.max(0, targetOffset);
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
  let lastText = null;
  let node = walker.nextNode();

  while (node) {
    const cleanLen = (node.nodeValue || "").replace(/\u200B/g, "").length;
    lastText = node;
    if (remaining <= cleanLen) {
      range.setStart(node, Math.min(remaining, node.nodeValue.length));
      range.collapse(true);
      sel.removeAllRanges();
      sel.addRange(range);
      return;
    }
    remaining -= cleanLen;
    node = walker.nextNode();
  }

  if (lastText) {
    range.setStart(lastText, lastText.nodeValue.length);
  } else {
    range.selectNodeContents(root);
  }
  range.collapse(true);
  sel.removeAllRanges();
  sel.addRange(range);
}

function mapCleanOffsetToDom(val, cleanTarget) {
  if (!val.includes("\u200B")) return Math.min(cleanTarget, val.length);
  let seen = 0;
  for (let i = 0; i < val.length; i++) {
    if (seen === cleanTarget) return i;
    if (val[i] !== "\u200B") seen += 1;
  }
  return val.length;
}

export function setSelectionByCharOffsets(root, anchorOffset, focusOffset, preventScroll = false) {
  if (!root) return;
  const aTarget = Math.max(0, Number(anchorOffset) || 0);
  const fTarget = Math.max(0, Number(focusOffset) || 0);
  if (aTarget === fTarget) {
    setCaretAtCharOffset(root, fTarget, preventScroll);
    return;
  }
  root.focus(preventScroll ? { preventScroll: true } : undefined);
  const sel = window.getSelection();
  if (!sel) return;

  const findPoint = (target) => {
    const fastPt = resolveGiantPointByOffset(root, target);
    if (fastPt) return fastPt;
    let remaining = Math.max(0, target);
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
    let lastText = null;
    let node = walker.nextNode();
    while (node) {
      const val = node.nodeValue || "";
      const cleanLen = cleanTextLength(val);
      lastText = node;
      if (remaining <= cleanLen) {
        return { node, offset: mapCleanOffsetToDom(val, remaining) };
      }
      remaining -= cleanLen;
      node = walker.nextNode();
    }
    if (lastText) {
      return { node: lastText, offset: (lastText.nodeValue || "").length };
    }
    return null;
  };

  const aPt = findPoint(aTarget);
  const fPt = findPoint(fTarget);
  if (!aPt || !fPt) {
    setCaretAtCharOffset(root, fTarget, preventScroll);
    return;
  }
  if (typeof sel.setBaseAndExtent === "function") {
    sel.setBaseAndExtent(aPt.node, aPt.offset, fPt.node, fPt.offset);
    return;
  }
  const range = document.createRange();
  const isForward = aTarget <= fTarget;
  const startPt = isForward ? aPt : fPt;
  const endPt = isForward ? fPt : aPt;
  range.setStart(startPt.node, startPt.offset);
  range.setEnd(endPt.node, endPt.offset);
  sel.removeAllRanges();
  sel.addRange(range);
}

export function createRangeAtCharOffsets(root, startOffset, endOffset = startOffset) {
  if (!root || typeof document === "undefined") return null;
  const targetStart = Math.max(0, startOffset);
  const targetEnd = Math.max(targetStart, endOffset);
  const fastStart = resolveGiantPointByOffset(root, targetStart);
  if (fastStart) {
    const fastEnd = targetEnd === targetStart ? fastStart : resolveGiantPointByOffset(root, targetEnd);
    if (fastEnd) {
      const range = document.createRange();
      range.setStart(fastStart.node, fastStart.offset);
      range.setEnd(fastEnd.node, fastEnd.offset);
      return range;
    }
  }
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
  let remainingStart = targetStart;
  let remainingEnd = targetEnd;
  let startNode = null;
  let startNodeOff = 0;
  let endNode = null;
  let endNodeOff = 0;
  let lastText = null;
  let node = walker.nextNode();

  while (node) {
    const val = node.nodeValue || "";
    const cleanLen = val.includes("\u200B") ? val.replace(/\u200B/g, "").length : val.length;
    lastText = node;
    if (!startNode && remainingStart <= cleanLen) {
      startNode = node;
      startNodeOff = mapCleanOffsetToDom(val, remainingStart);
    }
    if (!endNode && remainingEnd <= cleanLen) {
      endNode = node;
      endNodeOff = mapCleanOffsetToDom(val, remainingEnd);
      break;
    }
    remainingStart -= cleanLen;
    remainingEnd -= cleanLen;
    node = walker.nextNode();
  }

  const range = document.createRange();
  if (startNode) {
    range.setStart(startNode, startNodeOff);
  } else if (lastText) {
    range.setStart(lastText, (lastText.nodeValue || "").length);
  } else {
    return null;
  }
  if (endNode) {
    range.setEnd(endNode, endNodeOff);
  } else if (lastText) {
    range.setEnd(lastText, (lastText.nodeValue || "").length);
  } else {
    range.collapse(true);
  }
  return range;
}

export function scrollRangeIntoContainer(scrollEl, range, align = "center") {
  if (
    !scrollEl ||
    !range ||
    typeof scrollEl.getBoundingClientRect !== "function" ||
    typeof range.getBoundingClientRect !== "function"
  ) {
    return false;
  }
  let scrolled = false;
  for (let pass = 0; pass < 3; pass++) {
    const sr = scrollEl.getBoundingClientRect();
    if (sr.height <= 0) return scrolled;
    const rawScaleY = scrollEl.clientHeight > 0 ? sr.height / scrollEl.clientHeight : 1;
    const scaleY = Number.isFinite(rawScaleY) && rawScaleY > 0.05 ? rawScaleY : 1;
    let rr = range.getBoundingClientRect();
    if (rr.height <= 0 && typeof range.getClientRects === "function") {
      const rects = range.getClientRects();
      for (let i = 0; i < rects.length; i++) {
        if (rects[i] && rects[i].height > 0) {
          rr = rects[i];
          break;
        }
      }
    }
    if (rr.height <= 0) {
      const sc = range.startContainer;
      const baseEl = sc && sc.nodeType === 1 ? sc : sc?.parentElement || null;
      const fallbackEl =
        (typeof baseEl?.closest === "function" ? baseEl.closest(".sw-giant-chunk") : null) || baseEl;
      if (!fallbackEl || typeof fallbackEl.getBoundingClientRect !== "function") return scrolled;
      const pr = fallbackEl.getBoundingClientRect();
      if (pr.height <= 0) return scrolled;
      if (pr.top >= sr.top + 8 && pr.bottom <= sr.bottom - 8) return scrolled;
      const desiredFallbackTop =
        align === "start"
          ? sr.top + 24
          : sr.top + Math.max(24, (sr.height - pr.height) / 2);
      const nextFallbackTop = Math.max(0, scrollEl.scrollTop + (pr.top - desiredFallbackTop) / scaleY);
      if (Math.abs(nextFallbackTop - scrollEl.scrollTop) < 1) return scrolled;
      scrollEl.scrollTop = nextFallbackTop;
      scrolled = true;
      continue;
    }
    if (rr.top >= sr.top + 8 && rr.bottom <= sr.bottom - 8) return scrolled;
    const desiredTop =
      align === "start"
        ? sr.top + 24
        : sr.top + Math.max(24, (sr.height - rr.height) / 2);
    const nextTop = Math.max(0, scrollEl.scrollTop + (rr.top - desiredTop) / scaleY);
    if (Math.abs(nextTop - scrollEl.scrollTop) < 1) return scrolled;
    scrollEl.scrollTop = nextTop;
    scrolled = true;
  }
  return scrolled;
}

function nodePathFromRoot(root, node) {
  const path = [];
  let cur = node;
  while (cur && cur !== root) {
    const parent = cur.parentNode;
    if (!parent) return null;
    const idx = Array.prototype.indexOf.call(parent.childNodes, cur);
    if (idx === -1) return null;
    path.push(idx);
    cur = parent;
  }
  return cur === root ? path.reverse() : null;
}

function resolveNodePath(root, path) {
  let cur = root;
  for (let i = 0; i < path.length; i++) {
    cur = cur?.childNodes?.[path[i]];
    if (!cur) return null;
  }
  return cur;
}

function getPlainOrChunkedSegments(editable) {
  if (!editable) return null;
  const segments = [];
  let total = 0;
  for (const child of editable.childNodes) {
    if (child.nodeType === Node.TEXT_NODE) {
      const val = child.nodeValue || "";
      if (val.includes("\u200B")) return null;
      segments.push({ node: child, text: val, start: total, end: total + val.length });
      total += val.length;
    } else if (
      child.nodeType === Node.ELEMENT_NODE &&
      child.tagName === "SPAN" &&
      child.classList?.contains("sw-giant-chunk") &&
      child.childNodes.length <= 1
    ) {
      if (child.childNodes.length === 1) {
        const tn = child.childNodes[0];
        if (tn.nodeType !== Node.TEXT_NODE) return null;
        const val = tn.nodeValue || "";
        if (val.includes("\u200B")) return null;
        segments.push({ node: tn, el: child, text: val, start: total, end: total + val.length });
        total += val.length;
      } else {
        segments.push({ node: null, el: child, text: "", start: total, end: total });
      }
    } else {
      return null;
    }
  }
  return { segments, total };
}

function resolveBoundaryInSegments(segments, total, container, offset) {
  if (!container) return null;
  if (container.nodeType === Node.TEXT_NODE) {
    for (let i = 0; i < segments.length; i++) {
      if (segments[i].node === container) {
        return Math.min(segments[i].end, segments[i].start + Math.max(0, offset));
      }
    }
    return null;
  }
  if (container.nodeType === Node.ELEMENT_NODE && container.classList?.contains("sw-giant-chunk")) {
    for (let i = 0; i < segments.length; i++) {
      if (segments[i].el === container) {
        return offset <= 0 ? segments[i].start : segments[i].end;
      }
    }
    return null;
  }
  if (container.nodeType === Node.ELEMENT_NODE) {
    // Container is the editable root: offset is child index.
    const kids = container.childNodes;
    if (offset <= 0) return 0;
    if (offset >= kids.length) return total;
    const targetChild = kids[offset];
    for (let i = 0; i < segments.length; i++) {
      if (segments[i].node === targetChild || segments[i].el === targetChild) {
        return segments[i].start;
      }
    }
  }
  return null;
}

function isInlineFormattingWrapper(el) {
  if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
  const tag = el.tagName.toUpperCase();
  if (tag === "STRONG" || tag === "B" || tag === "EM" || tag === "I" || tag === "DEL" || tag === "S" || tag === "STRIKE" || tag === "MARK" || tag === "CODE") {
    return true;
  }
  return el.classList?.contains("sw-inline-color") || false;
}

function computeInsertedMdAndPlainLen(insertStr, isInlinePaste, pageLookup, insideCode = false) {
  const raw = String(insertStr ?? "");
  if (!raw) return { md: "", plainLen: 0, html: "" };
  const normalized = isInlinePaste ? raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n") : raw;
  if (!isInlinePaste || insideCode || !/[\n[\]`\\$=~*<&>"]/.test(normalized)) {
    return { md: normalized, plainLen: normalized.length, html: null };
  }
  const tpl = document.createElement("template");
  tpl.innerHTML = inlineMarkdownToHtml(normalized, pageLookup);
  const wrap = document.createElement("div");
  wrap.appendChild(tpl.content.cloneNode(true));
  return {
    md: domToInlineMarkdown(wrap),
    plainLen: (wrap.textContent || "").replace(/\u200B/g, "").length,
    html: tpl.innerHTML,
  };
}

/**
 * Captures an immutable snapshot of the current editable selection and the
 * exact resulting Markdown before any modal steals focus or blurs the DOM.
 */
export function captureEditableSelectionSnapshot(
  editable,
  block,
  { insertStr = "", isInlinePaste = false, pageLookup = null } = {}
) {
  if (!editable || typeof window === "undefined") return null;
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  const host = range.commonAncestorContainer;
  if (host !== editable && !editable.contains(host)) return null;

  const coversAll = !range.collapsed && editableSelectionCoversAll(editable);
  const expectedBlockContent = String(block?.content ?? "");
  const callout = block?.type === "quote" ? parseCalloutContent(expectedBlockContent) : null;
  const wrapCalloutMd = (domMd) => (callout ? joinCalloutContent(callout, domMd) : domMd);
  const wrapCalloutBefore = (domBefore) => {
    if (!callout) return domBefore;
    if (domBefore) return joinCalloutContent(callout, domBefore);
    return callout.sep ? callout.prefix : `${callout.leading}${callout.rawTag}\n`;
  };
  const plainInfo = getPlainOrChunkedSegments(editable);

  if (plainInfo) {
    const startOffset = coversAll
      ? 0
      : resolveBoundaryInSegments(plainInfo.segments, plainInfo.total, range.startContainer, range.startOffset);
    const endOffset = coversAll
      ? plainInfo.total
      : resolveBoundaryInSegments(plainInfo.segments, plainInfo.total, range.endContainer, range.endOffset);
    if (typeof startOffset === "number" && typeof endOffset === "number") {
      const safeStart = Math.max(0, Math.min(plainInfo.total, Math.min(startOffset, endOffset)));
      const safeEnd = Math.max(safeStart, Math.min(plainInfo.total, Math.max(startOffset, endOffset)));
      const liveBodyText = plainInfo.segments.map((s) => s.text).join("");
      const ins = computeInsertedMdAndPlainLen(insertStr, isInlinePaste, pageLookup, false);
      const beforeBody = liveBodyText.slice(0, safeStart);
      const selectedMd = liveBodyText.slice(safeStart, safeEnd);
      const afterMd = liveBodyText.slice(safeEnd);
      const nextBody = beforeBody + ins.md + afterMd;
      return {
        coversAll,
        expectedBlockContent,
        liveContent: wrapCalloutMd(liveBodyText),
        beforeMd: wrapCalloutBefore(beforeBody),
        selectedMd,
        afterMd,
        nextContent: wrapCalloutMd(nextBody),
        caretStartOffset: safeStart,
        caretAfterOffset: safeStart + ins.plainLen,
      };
    }
  }

  const liveBodyMd = domToInlineMarkdown(editable);
  const liveContent = wrapCalloutMd(liveBodyMd);
  const caretStartOffset = getCaretOffsetInText(editable);
  if (coversAll) {
    const ins = computeInsertedMdAndPlainLen(insertStr, isInlinePaste, pageLookup, false);
    return {
      coversAll: true,
      expectedBlockContent,
      liveContent,
      beforeMd: callout ? wrapCalloutBefore("") : "",
      selectedMd: liveBodyMd,
      afterMd: "",
      nextContent: wrapCalloutMd(ins.md),
      caretStartOffset: 0,
      caretAfterOffset: ins.plainLen,
    };
  }

  const startPath = nodePathFromRoot(editable, range.startContainer);
  const endPath = nodePathFromRoot(editable, range.endContainer);
  if (!startPath || !endPath) return null;

  const { before: beforeMd, after: afterMd } = extractInlineMdBeforeAndAfterCaret(editable);
  const clone = editable.cloneNode(true);
  const cStart = resolveNodePath(clone, startPath);
  const cEnd = resolveNodePath(clone, endPath);
  if (!cStart || !cEnd) return null;

  const cloneRange = document.createRange();
  cloneRange.setStart(cStart, range.startOffset);
  cloneRange.setEnd(cEnd, range.endOffset);

  const anchorEl =
    cStart.nodeType === Node.ELEMENT_NODE ? cStart : cStart.parentElement;
  const insideCode = Boolean(anchorEl?.closest?.("code"));

  // Preserve enclosing inline formatting wrappers when capturing selected Markdown.
  const selWrap = document.createElement("div");
  selWrap.appendChild(cloneRange.cloneContents());
  let anc = cloneRange.commonAncestorContainer;
  if (anc && anc.nodeType !== Node.ELEMENT_NODE) anc = anc.parentElement;
  const wrappers = [];
  while (anc && anc !== clone) {
    if (isInlineFormattingWrapper(anc)) {
      wrappers.push(anc.cloneNode(false));
    }
    anc = anc.parentElement;
  }
  let wrappedRoot = selWrap;
  if (wrappers.length > 0) {
    const outer = document.createElement("div");
    let cur = outer;
    for (let i = wrappers.length - 1; i >= 0; i--) {
      cur.appendChild(wrappers[i]);
      cur = wrappers[i];
    }
    while (selWrap.firstChild) cur.appendChild(selWrap.firstChild);
    wrappedRoot = outer;
  }
  const selectedMd = domToInlineMarkdown(wrappedRoot);

  const ins = computeInsertedMdAndPlainLen(insertStr, isInlinePaste, pageLookup, insideCode);
  cloneRange.deleteContents();
  if (insertStr) {
    if (isInlinePaste && ins.html !== null) {
      const tpl = document.createElement("template");
      tpl.innerHTML = ins.html;
      cloneRange.insertNode(tpl.content);
    } else if (!isInlinePaste && insertStr === "\n") {
      const br = document.createElement("br");
      cloneRange.insertNode(br);
      if (!br.nextSibling) {
        br.parentNode?.appendChild(document.createElement("br"));
      }
    } else {
      cloneRange.insertNode(document.createTextNode(isInlinePaste ? ins.md : insertStr));
    }
  }
  const nextContent = wrapCalloutMd(domToInlineMarkdown(clone));

  return {
    coversAll: false,
    expectedBlockContent,
    liveContent,
    beforeMd: wrapCalloutBefore(beforeMd),
    selectedMd,
    afterMd,
    nextContent,
    caretStartOffset,
    caretAfterOffset: caretStartOffset + ins.plainLen,
  };
}

export function extractInlineMdBeforeAndAfterCaret(editableEl) {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || !editableEl.contains(sel.getRangeAt(0).startContainer)) {
    return { before: domToInlineMarkdown(editableEl), after: "" };
  }
  const range = sel.getRangeAt(0);

  const beforeRange = document.createRange();
  beforeRange.selectNodeContents(editableEl);
  beforeRange.setEnd(range.startContainer, range.startOffset);
  const beforeWrap = document.createElement("div");
  beforeWrap.appendChild(beforeRange.cloneContents());

  const afterRange = document.createRange();
  afterRange.selectNodeContents(editableEl);
  afterRange.setStart(range.endContainer, range.endOffset);
  const afterWrap = document.createElement("div");
  afterWrap.appendChild(afterRange.cloneContents());

  return {
    before: domToInlineMarkdown(beforeWrap),
    after: domToInlineMarkdown(afterWrap),
  };
}

export function isLocalAssetImageSrc(src) {
  if (!src) return false;
  const s = String(src).trim();
  if (!s || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s) || s.startsWith("//")) return false;
  return true;
}

export function classifyImageSrc(src) {
  const s = String(src || "").trim();
  if (!s) return { kind: "invalid", host: "", isHttps: false, isAllowedData: false };
  const lower = s.toLowerCase();
  if (lower.startsWith("https://") || lower.startsWith("http://") || s.startsWith("//")) {
    const isHttps = lower.startsWith("https://");
    let host = "";
    try {
      const normalized = s.startsWith("//") ? `https:${s}` : s;
      host = new URL(normalized).host || "";
    } catch {
      host = "";
    }
    return { kind: "remote", host, isHttps, isAllowedData: false };
  }
  if (lower.startsWith("data:")) {
    const isAllowedData = /^data:image\/(?:png|jpeg|jpg|gif|webp|bmp);base64,/i.test(s);
    return { kind: "data", host: "", isHttps: false, isAllowedData };
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s)) {
    return { kind: "invalid", host: "", isHttps: false, isAllowedData: false };
  }
  return { kind: "local", host: "", isHttps: false, isAllowedData: false };
}

function parseSvgTagAttr(openTag, attrName) {
  const re = new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i");
  const m = openTag.match(re);
  return m ? (m[1] ?? m[2] ?? m[3] ?? "").trim() : "";
}

function parseSvgPositiveLength(raw) {
  if (!raw || raw.includes("%")) return null;
  const m = raw.match(/^([0-9]*\.?[0-9]+)(?:px)?$/i);
  if (!m) return null;
  const val = Number(m[1]);
  return Number.isFinite(val) && val > 0 ? val : null;
}

/**
 * Inspects a data:image/svg+xml URL's opening <svg> tag to detect viewBox-only
 * fluid SVGs that would collapse to 0x0 inside shrink-to-fit containers.
 */
export function extractSvgIntrinsicBox(dataUrl) {
  const s = String(dataUrl || "").trim();
  const match = s.match(/^data:image\/svg\+xml([^,]*),/i);
  if (!match) return null;
  const meta = (match[1] || "").toLowerCase();
  const payload = s.slice(match[0].length);
  let header = "";
  try {
    if (meta.includes(";base64")) {
      const compact = payload.replace(/\s+/g, "");
      const sliceLen = Math.floor(Math.min(compact.length, 2048) / 4) * 4;
      if (sliceLen === 0) return { fluid: true, width: null, height: null };
      header = atob(compact.slice(0, sliceLen));
    } else {
      header = decodeURIComponent(payload.slice(0, 2048));
    }
  } catch {
    return { fluid: true, width: null, height: null };
  }
  const tagMatch = header.match(/<svg\b[^>]*>/i);
  if (!tagMatch) return { fluid: true, width: null, height: null };
  const openTag = tagMatch[0];
  const width = parseSvgPositiveLength(parseSvgTagAttr(openTag, "width"));
  const height = parseSvgPositiveLength(parseSvgTagAttr(openTag, "height"));
  if (width !== null && height !== null) {
    return { fluid: false, width, height };
  }
  const viewBoxRaw = parseSvgTagAttr(openTag, "viewBox");
  if (viewBoxRaw) {
    const parts = viewBoxRaw.split(/[\s,]+/).filter(Boolean).map(Number);
    if (parts.length === 4 && parts.every(Number.isFinite) && parts[2] > 0 && parts[3] > 0) {
      return { fluid: true, width: parts[2], height: parts[3] };
    }
  }
  return { fluid: true, width: null, height: null };
}

/**
 * Gives viewBox-only SVG <img> elements explicit fluid sizing and aspect ratio,
 * and resets those overrides for explicit-size SVGs and raster images.
 */
export function applySvgImageSizing(imgEl, frameEl, dataUrl, { maxHeightPx = 540 } = {}) {
  if (!imgEl) return null;
  imgEl.classList?.remove?.("is-svg-fluid");
  if (imgEl.style) {
    imgEl.style.aspectRatio = "";
    imgEl.style.width = "";
  }
  if (frameEl) {
    frameEl.classList?.remove?.("is-svg-fluid");
    if (frameEl.style) {
      frameEl.style.maxWidth = "";
    }
  }
  const box = extractSvgIntrinsicBox(dataUrl);
  if (!box?.fluid) return box;
  imgEl.classList?.add?.("is-svg-fluid");
  if (frameEl) frameEl.classList?.add?.("is-svg-fluid");
  if (box.width > 0 && box.height > 0) {
    const cappedW =
      maxHeightPx > 0 && box.height > maxHeightPx
        ? Math.round(maxHeightPx * (box.width / box.height))
        : Math.round(box.width);
    if (frameEl?.style) {
      frameEl.style.maxWidth = `min(100%, ${cappedW}px)`;
    } else if (imgEl.style) {
      imgEl.style.width = `min(100%, ${cappedW}px)`;
    }
    if (imgEl.style) {
      imgEl.style.aspectRatio = `${box.width} / ${box.height}`;
    }
  }
  return box;
}

export function collectLocalImageSrcs(blocks) {
  const out = new Set();
  for (const b of blocks || []) {
    if (b?.type === "image" && isLocalAssetImageSrc(b.src)) {
      out.add(String(b.src).trim());
    }
  }
  return out;
}

export function stripBlockTriggerPrefix(text, targetType) {
  const s = String(text || "");
  if (targetType === "heading") {
    return s.replace(/^#{1,5}(?:[\u00A0 ]+|$)/, "");
  }
  if (targetType === "bullet_list") {
    return s.replace(/^[-*+](?:[\u00A0 ]+|$)/, "");
  }
  if (targetType === "numbered_list") {
    return s.replace(/^\d+\.(?:[\u00A0 ]+|$)/, "");
  }
  if (targetType === "todo") {
    return s.replace(/^(?:[-*+][\u00A0 ]*\[[ xX]?\]|\[\])(?:[\u00A0 ]+|$)/, "");
  }
  if (targetType === "quote") {
    return s.replace(/^>(?:[\u00A0 ]+|$)/, "");
  }
  return s;
}

export const CALLOUT_TYPES = [
  { id: "note", tag: "NOTE", label: "Note" },
  { id: "tip", tag: "TIP", label: "Tip" },
  { id: "important", tag: "IMPORTANT", label: "Important" },
  { id: "warning", tag: "WARNING", label: "Warning" },
  { id: "caution", tag: "CAUTION", label: "Caution" },
];

export const CALLOUT_META_BY_ID = Object.fromEntries(CALLOUT_TYPES.map((t) => [t.id, t]));

export const CALLOUT_ICONS = {
  note: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="8" r="6"/><path d="M8 7.2v3.6M8 5h.01"/></svg>',
  tip: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M6.2 12.2h3.6M6.8 14h2.4"/><path d="M5.4 9.7a4 4 0 1 1 5.2 0c-.5.4-.8 1-.8 1.6v.2H6.2v-.2c0-.6-.3-1.2-.8-1.6z"/></svg>',
  important: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M3 3h10a1.5 1.5 0 0 1 1.5 1.5v6A1.5 1.5 0 0 1 13 12H7.2L4 14.3V12H3a1.5 1.5 0 0 1-1.5-1.5v-6A1.5 1.5 0 0 1 3 3z"/><path d="M8 5.8v2.6M8 10h.01"/></svg>',
  warning: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M7.1 2.7a1 1 0 0 1 1.8 0l5.2 9.4A1 1 0 0 1 13.2 13.5H2.8a1 1 0 0 1-.9-1.4z"/><path d="M8 6.4v3M8 11.2h.01"/></svg>',
  caution: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M5.6 2h4.8l3.6 3.6v4.8L10.4 14H5.6L2 10.4V5.6z"/><path d="M8 5.2v3.2M8 10.8h.01"/></svg>',
};

export const CALLOUT_CHEVRON_SVG =
  '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4.5 6.5L8 10l3.5-3.5"/></svg>';

const CALLOUT_TAG_RE = /^([ \t]*)(\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\])([ \t]*\r?\n|[ \t]+|$)([\s\S]*)$/i;

/**
 * Splits a callout quote block's content into its exact original prefix and body.
 * Returns null for normal quotes and unknown tags (e.g. [!FOO]).
 * Invariant: parsed.prefix + parsed.body === content byte-for-byte.
 */
export function parseCalloutContent(content) {
  if (typeof content !== "string") return null;
  const m = CALLOUT_TAG_RE.exec(content);
  if (!m) return null;
  const leading = m[1];
  const rawTag = m[2];
  const type = m[3].toLowerCase();
  const sep = m[4];
  const body = m[5];
  return { leading, rawTag, type, sep, body, prefix: leading + rawTag + sep };
}

export function isCalloutBlock(block) {
  return Boolean(block && block.type === "quote" && parseCalloutContent(block.content));
}

/**
 * Reattaches the callout tag prefix to an edited body string.
 * Leaves untouched content byte-identical (preserving lowercase tags and separators).
 */
export function joinCalloutContent(parsed, nextBody) {
  const body = String(nextBody ?? "");
  if (!parsed) return body;
  if (body === parsed.body) return parsed.prefix + parsed.body;
  if (body === "") return parsed.leading + parsed.rawTag;
  if (parsed.sep === "") return `${parsed.leading}${parsed.rawTag}\n${body}`;
  return `${parsed.leading}${parsed.rawTag}${parsed.sep}${body}`;
}

export function replaceCalloutType(content, nextType) {
  const parsed = parseCalloutContent(content);
  const meta = CALLOUT_META_BY_ID[String(nextType || "").toLowerCase()];
  if (!parsed || !meta) return content;
  return `${parsed.leading}[!${meta.tag}]${parsed.sep}${parsed.body}`;
}

export function stripCalloutPrefix(content) {
  const parsed = parseCalloutContent(content);
  return parsed ? parsed.body : String(content ?? "");
}

export function getCalloutDisplayBody(block) {
  if (block?.type === "quote") {
    const parsed = parseCalloutContent(block.content);
    if (parsed) return parsed.body;
  }
  return String(block?.content ?? "");
}

export function isEditableHtmlUnchanged(editable, nextHtml) {
  if (!editable) return false;
  if (editable.innerHTML === nextHtml) return true;
  if (typeof document === "undefined") return false;
  const probe = document.createElement("div");
  probe.innerHTML = nextHtml;
  return editable.innerHTML === probe.innerHTML;
}

export function restoreSelectionOffsetsNoFocus(editable, offsets) {
  if (!editable || !offsets || typeof window === "undefined") return;
  const anchor = Math.max(0, Number(offsets.anchor ?? offsets.anchorOffset) || 0);
  const focus = Math.max(0, Number(offsets.focus ?? offsets.focusOffset) || 0);
  const start = Math.min(anchor, focus);
  const end = Math.max(anchor, focus);
  const range = createRangeAtCharOffsets(editable, start, end);
  if (!range) return;
  const sel = window.getSelection();
  if (!sel) return;
  sel.removeAllRanges();
  if (anchor > focus && typeof sel.setBaseAndExtent === "function") {
    sel.setBaseAndExtent(
      range.endContainer,
      range.endOffset,
      range.startContainer,
      range.startOffset
    );
  } else {
    sel.addRange(range);
  }
}

export function stripBlockText(block, includeRaw = false) {
  if (!block || typeof block !== "object") return block;
  const out = {};
  const keys = Object.keys(block);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (k === "content" || (includeRaw && k === "raw")) continue;
    const v = block[k];
    out[k] = Array.isArray(v) ? cloneBlock({ v }).v : v;
  }
  return out;
}

export const MAX_HISTORY_BYTES = 8 * 1024 * 1024; // 8 MiB combined undo/redo budget
export const GIANT_BLOCK_CHAR_THRESHOLD = 100000;

/**
 * Block-based editor with collapsible headings, bold/inline-code, code blocks, and @@ links.
 */
