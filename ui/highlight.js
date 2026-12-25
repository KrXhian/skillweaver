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

import { escapeHtml } from "./inline.js";

const MAX_HIGHLIGHT_LEN = 120000;

const LANG_ALIASES = {
  "": "text",
  plain: "text",
  plaintext: "text",
  txt: "text",
  text: "text",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  javascript: "javascript",
  jsx: "jsx",
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  typescript: "typescript",
  tsx: "tsx",
  py: "python",
  python: "python",
  rs: "rust",
  rust: "rust",
  sql: "sql",
  pgsql: "sql",
  postgres: "sql",
  postgresql: "sql",
  mysql: "sql",
  sqlite: "sql",
  tsql: "sql",
  plsql: "sql",
  bigquery: "sql",
  snowflake: "sql",
  duckdb: "sql",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  shell: "bash",
  ps1: "powershell",
  pwsh: "powershell",
  powershell: "powershell",
  html: "markup",
  htm: "markup",
  xml: "markup",
  svg: "markup",
  markup: "markup",
  css: "css",
  scss: "css",
  less: "css",
  json: "json",
  jsonc: "json",
  json5: "json",
  yaml: "yaml",
  yml: "yaml",
  toml: "toml",
  md: "markdown",
  markdown: "markdown",
  mmd: "mermaid",
  mermaid: "mermaid",
  c: "c",
  h: "c",
  cpp: "cpp",
  hpp: "cpp",
  cc: "cpp",
  "c++": "cpp",
  cs: "csharp",
  csharp: "csharp",
  java: "java",
  go: "go",
  golang: "go",
  docker: "docker",
  dockerfile: "docker",
  diff: "diff",
  regex: "regex",
};

/** Normalizes a code block language identifier to a Prism grammar key. */
export function normalizeLanguage(lang) {
  const key = String(lang || "").trim().split(/\s+/)[0].toLowerCase();
  return LANG_ALIASES[key] || key || "text";
}

const MERMAID_TOKEN_RE =
  /(%%[^\n]*)|("(?:\\.|[^"\\])*")|(\b(?:graph|flowchart|sequenceDiagram|classDiagram|stateDiagram-v2|stateDiagram|erDiagram|gantt|pie|mindmap|gitGraph|journey|quadrantChart)\b)|(\b(?:TD|TB|BT|RL|LR)\b)|(\b(?:subgraph|end|participant|actor|loop|alt|else|opt|par|and|rect|note|activate|deactivate|classDef|class|style|linkStyle|click|section|direction|title|dateFormat|axisFormat|state|as)\b)|(<-->|<==>|-\.->|-\.-|==>|<--|-->|-->>|->>|--x|-x|--o|-o|---)|(\[\[|\]\]|\(\(|\)\)|\{\{|\}\}|[[\](){}|;:])|(\b\d+(?:\.\d+)?\b)/g;

/** Lightweight single-pass Mermaid syntax highlighter returning HTML-escaped token spans. */
function highlightMermaid(code) {
  let out = "";
  let lastIndex = 0;
  MERMAID_TOKEN_RE.lastIndex = 0;
  let m;
  while ((m = MERMAID_TOKEN_RE.exec(code)) !== null) {
    if (m.index > lastIndex) {
      out += escapeHtml(code.slice(lastIndex, m.index));
    }
    let cls = "";
    if (m[1]) cls = "comment";
    else if (m[2]) cls = "string";
    else if (m[3]) cls = "class-name";
    else if (m[4]) cls = "constant";
    else if (m[5]) cls = "keyword";
    else if (m[6]) cls = "operator";
    else if (m[7]) cls = "punctuation";
    else if (m[8]) cls = "number";
    out += `<span class="token ${cls}">${escapeHtml(m[0])}</span>`;
    lastIndex = MERMAID_TOKEN_RE.lastIndex;
  }
  if (lastIndex < code.length) {
    out += escapeHtml(code.slice(lastIndex));
  }
  return out;
}

let prismLoadPromise = null;

export function isPrismReady() {
  return typeof window !== "undefined" && Boolean(window.Prism?.highlight && window.Prism?.languages);
}

/**
 * Lazily injects vendored Prism.js once on first non-trivial code block render.
 */
export function ensurePrismLoaded() {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return Promise.resolve(null);
  }
  if (isPrismReady()) {
    return Promise.resolve(window.Prism);
  }
  if (prismLoadPromise) {
    return prismLoadPromise;
  }
  prismLoadPromise = new Promise((resolve, reject) => {
    const head = document.head || document.documentElement;
    const existing = head.querySelector('script[data-sw-prism="js"]');
    if (existing) {
      if (isPrismReady()) {
        resolve(window.Prism);
        return;
      }
      existing.addEventListener("load", () => resolve(window.Prism || null), { once: true });
      existing.addEventListener(
        "error",
        () => reject(new Error("Failed to load vendored Prism script")),
        { once: true }
      );
      return;
    }
    const script = document.createElement("script");
    script.src = "vendor/prism.min.js";
    script.async = true;
    script.setAttribute("data-manual", "");
    script.dataset.swPrism = "js";
    script.addEventListener("load", () => resolve(window.Prism || null), { once: true });
    script.addEventListener(
      "error",
      () => {
        prismLoadPromise = null;
        reject(new Error("Failed to load vendored Prism script"));
      },
      { once: true }
    );
    head.appendChild(script);
  });
  return prismLoadPromise;
}

/**
 * Highlights source code into safe HTML tokens via vendored Prism.js (plus built-in Mermaid support).
 * Always returns HTML-escaped output; falls back to plain escaped text for `text` or unknown languages.
 */
export function highlightCode(code, language) {
  if (!code) return "";
  if (code.length > MAX_HIGHLIGHT_LEN) return escapeHtml(code);

  const lang = normalizeLanguage(language);
  if (lang === "text") return escapeHtml(code);
  if (lang === "mermaid") return highlightMermaid(code);

  const grammar = window.Prism?.languages?.[lang];
  if (!grammar) return escapeHtml(code);

  try {
    return window.Prism.highlight(code, grammar, lang);
  } catch {
    return escapeHtml(code);
  }
}
