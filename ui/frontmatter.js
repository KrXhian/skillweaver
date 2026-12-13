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

const DATE_RE =
  /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

const NUMBER_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

/**
 * Validates outer `---` and closing `---` / `...` delimiters without mutating body lines,
 * comments, or line endings.
 */
export function extractFrontmatterBody(raw) {
  const source = String(raw || "");
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const lines = source.split(/\r?\n/);

  if (lines.length < 2 || lines[0].trimEnd() !== "---") {
    return {
      valid: false,
      openDelim: "---",
      bodyLines: [],
      closeDelim: "---",
      trailingLines: [],
      eol,
    };
  }

  let closeIdx = -1;
  for (let i = 1; i < lines.length; i += 1) {
    const trimmedEnd = lines[i].trimEnd();
    if (trimmedEnd === "---" || trimmedEnd === "...") {
      closeIdx = i;
      break;
    }
  }

  if (closeIdx === -1) {
    return {
      valid: false,
      openDelim: lines[0],
      bodyLines: [],
      closeDelim: "---",
      trailingLines: [],
      eol,
    };
  }

  return {
    valid: true,
    openDelim: lines[0],
    bodyLines: lines.slice(1, closeIdx),
    closeDelim: lines[closeIdx],
    trailingLines: lines.slice(closeIdx + 1),
    eol,
  };
}

/** Returns true if `raw` is a valid fenced YAML frontmatter block. */
export function hasFrontmatterSyntax(raw) {
  return extractFrontmatterBody(raw).valid;
}

function unquoteSingle(str) {
  return str.slice(1, -1).replace(/''/g, "'");
}

function unquoteDouble(str) {
  const inner = str.slice(1, -1);
  let out = "";
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (ch === "\\" && i + 1 < inner.length) {
      const next = inner[i + 1];
      i += 1;
      if (next === "n") out += "\n";
      else if (next === "r") out += "\r";
      else if (next === "t") out += "\t";
      else if (next === '"') out += '"';
      else if (next === "\\") out += "\\";
      else if (next === "/") out += "/";
      else if (next === "0") out += "\0";
      else if (next === "b") out += "\b";
      else if (next === "f") out += "\f";
      else out += `\\${next}`;
    } else {
      out += ch;
    }
  }
  return out;
}

function parseTopLevelKeyLine(line) {
  if (!line || /^\s/.test(line) || line.startsWith("#") || line.startsWith("-")) {
    return null;
  }

  if (line.startsWith('"')) {
    let i = 1;
    let escaped = false;
    while (i < line.length) {
      const ch = line[i];
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        break;
      }
      i += 1;
    }
    if (i >= line.length) return null;
    const rawKey = line.slice(0, i + 1);
    const afterKey = line.slice(i + 1);
    const m = afterKey.match(/^([ \t]*):(?:([ \t]+.*)|[ \t]*)$/);
    if (!m) return null;
    return {
      key: unquoteDouble(rawKey),
      rawKey: `${rawKey}${m[1] || ""}`,
      rest: m[2] || "",
    };
  }

  if (line.startsWith("'")) {
    let i = 1;
    while (i < line.length) {
      if (line[i] === "'") {
        if (line[i + 1] === "'") {
          i += 2;
          continue;
        }
        break;
      }
      i += 1;
    }
    if (i >= line.length) return null;
    const rawKey = line.slice(0, i + 1);
    const afterKey = line.slice(i + 1);
    const m = afterKey.match(/^([ \t]*):(?:([ \t]+.*)|[ \t]*)$/);
    if (!m) return null;
    return {
      key: unquoteSingle(rawKey),
      rawKey: `${rawKey}${m[1] || ""}`,
      rest: m[2] || "",
    };
  }

  const m = line.match(/^([^:#\s][^:]*?):(?:[ \t]+(.*)|[ \t]*)$/);
  if (!m) return null;
  return {
    key: m[1].trimEnd(),
    rawKey: m[1],
    rest: m[2] || "",
  };
}

function splitValueAndComment(rawRest) {
  const trimmedStart = String(rawRest || "").trimStart();
  if (!trimmedStart) {
    return { valPart: "", inlineComment: "" };
  }

  if (trimmedStart.startsWith("#")) {
    return { valPart: "", inlineComment: ` ${trimmedStart}` };
  }

  if (trimmedStart.startsWith('"')) {
    let i = 1;
    let escaped = false;
    while (i < trimmedStart.length) {
      const ch = trimmedStart[i];
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        const valPart = trimmedStart.slice(0, i + 1);
        const tail = trimmedStart.slice(i + 1);
        const cm = tail.match(/^([ \t]+#.*)$/);
        if (cm) return { valPart, inlineComment: cm[1] };
        if (!tail.trim()) return { valPart, inlineComment: "" };
        return { valPart: trimmedStart.trimEnd(), inlineComment: "" };
      }
      i += 1;
    }
    return { valPart: trimmedStart.trimEnd(), inlineComment: "" };
  }

  if (trimmedStart.startsWith("'")) {
    let i = 1;
    while (i < trimmedStart.length) {
      if (trimmedStart[i] === "'") {
        if (trimmedStart[i + 1] === "'") {
          i += 2;
          continue;
        }
        const valPart = trimmedStart.slice(0, i + 1);
        const tail = trimmedStart.slice(i + 1);
        const cm = tail.match(/^([ \t]+#.*)$/);
        if (cm) return { valPart, inlineComment: cm[1] };
        if (!tail.trim()) return { valPart, inlineComment: "" };
        return { valPart: trimmedStart.trimEnd(), inlineComment: "" };
      }
      i += 1;
    }
    return { valPart: trimmedStart.trimEnd(), inlineComment: "" };
  }

  if (trimmedStart.startsWith("[")) {
    let depth = 0;
    let quote = null;
    let escaped = false;
    for (let i = 0; i < trimmedStart.length; i += 1) {
      const ch = trimmedStart[i];
      if (quote === '"') {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') quote = null;
        continue;
      }
      if (quote === "'") {
        if (ch === "'") {
          if (trimmedStart[i + 1] === "'") i += 1;
          else quote = null;
        }
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === "[") {
        depth += 1;
      } else if (ch === "]") {
        depth -= 1;
        if (depth === 0) {
          const valPart = trimmedStart.slice(0, i + 1);
          const tail = trimmedStart.slice(i + 1);
          const cm = tail.match(/^([ \t]+#.*)$/);
          if (cm) return { valPart, inlineComment: cm[1] };
          if (!tail.trim()) return { valPart, inlineComment: "" };
          return { valPart: trimmedStart.trimEnd(), inlineComment: "" };
        }
      }
    }
    return { valPart: trimmedStart.trimEnd(), inlineComment: "" };
  }

  const commentIdx = trimmedStart.search(/[ \t]+#/);
  if (commentIdx !== -1) {
    return {
      valPart: trimmedStart.slice(0, commentIdx).trimEnd(),
      inlineComment: trimmedStart.slice(commentIdx),
    };
  }
  return { valPart: trimmedStart.trimEnd(), inlineComment: "" };
}

function parseInlineArray(valPart) {
  const inner = valPart.slice(1, -1).trim();
  if (!inner) return { ok: true, items: [] };

  const items = [];
  let i = 0;
  while (i < inner.length) {
    while (i < inner.length && /\s/.test(inner[i])) i += 1;
    if (i >= inner.length) break;

    const ch = inner[i];
    if (ch === "[" || ch === "{") {
      return { ok: false, items: [] };
    }

    if (ch === '"') {
      let j = i + 1;
      let escaped = false;
      while (j < inner.length) {
        if (escaped) escaped = false;
        else if (inner[j] === "\\") escaped = true;
        else if (inner[j] === '"') break;
        j += 1;
      }
      if (j >= inner.length) return { ok: false, items: [] };
      items.push(unquoteDouble(inner.slice(i, j + 1)));
      i = j + 1;
      while (i < inner.length && /\s/.test(inner[i])) i += 1;
      if (i < inner.length) {
        if (inner[i] !== ",") return { ok: false, items: [] };
        i += 1;
      }
      continue;
    }

    if (ch === "'") {
      let j = i + 1;
      while (j < inner.length) {
        if (inner[j] === "'") {
          if (inner[j + 1] === "'") {
            j += 2;
            continue;
          }
          break;
        }
        j += 1;
      }
      if (j >= inner.length) return { ok: false, items: [] };
      items.push(unquoteSingle(inner.slice(i, j + 1)));
      i = j + 1;
      while (i < inner.length && /\s/.test(inner[i])) i += 1;
      if (i < inner.length) {
        if (inner[i] !== ",") return { ok: false, items: [] };
        i += 1;
      }
      continue;
    }

    let j = i;
    while (j < inner.length && inner[j] !== ",") {
      if (inner[j] === "[" || inner[j] === "{") return { ok: false, items: [] };
      j += 1;
    }
    const token = inner.slice(i, j).trim();
    if (token) items.push(token);
    i = j + 1;
  }

  return { ok: true, items };
}

function parseSimpleScalar(rawToken) {
  const s = String(rawToken || "").trim();
  if (!s) return "";
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    return unquoteDouble(s);
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return unquoteSingle(s);
  }
  return s;
}

/**
 * Parses top-level YAML frontmatter entries into typed property descriptors
 * while tracking exact `lineStart..=lineEnd` ranges for lossless line patching.
 */
export function parseFrontmatterEntries(raw) {
  const { valid, bodyLines } = extractFrontmatterBody(raw);
  if (!valid) return [];

  const entries = [];
  let i = 0;

  while (i < bodyLines.length) {
    const line = bodyLines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      i += 1;
      continue;
    }

    const parsedKey = parseTopLevelKeyLine(line);
    if (!parsedKey) {
      i += 1;
      continue;
    }

    const { valPart, inlineComment } = splitValueAndComment(parsedKey.rest);
    const lineStart = i;
    let lineEnd = i;
    let j = i + 1;

    while (j < bodyLines.length) {
      const next = bodyLines[j];
      const nextTrimmed = next.trim();
      if (!nextTrimmed) {
        let k = j + 1;
        while (k < bodyLines.length && !bodyLines[k].trim()) k += 1;
        if (k >= bodyLines.length) break;
        const afterBlank = bodyLines[k];
        if (
          /^\s+/.test(afterBlank) ||
          (valPart === "" && /^-[ \t]*(?:$|[^-])/.test(afterBlank))
        ) {
          lineEnd = k;
          j = k + 1;
          continue;
        }
        break;
      }
      if (/^\s+/.test(next)) {
        lineEnd = j;
        j += 1;
        continue;
      }
      if (valPart === "" && /^-(?:[ \t]+.*|[ \t]*)$/.test(next)) {
        lineEnd = j;
        j += 1;
        continue;
      }
      break;
    }

    const contLines = bodyLines.slice(lineStart + 1, lineEnd + 1);
    const hasContinuations = contLines.some((l) => l.trim() !== "");

    let entry = null;

    if (
      valPart.startsWith("|") ||
      valPart.startsWith(">") ||
      valPart.startsWith("&") ||
      valPart.startsWith("*") ||
      valPart.startsWith("{") ||
      valPart.startsWith("!")
    ) {
      entry = {
        key: parsedKey.key,
        rawKey: parsedKey.rawKey,
        value: valPart,
        type: "complex",
        items: [],
        lineStart,
        lineEnd,
        complex: true,
        inlineComment,
        quoteStyle: null,
        listStyle: null,
        listIndent: "  ",
      };
    } else if (hasContinuations) {
      if (valPart !== "") {
        entry = {
          key: parsedKey.key,
          rawKey: parsedKey.rawKey,
          value: valPart,
          type: "complex",
          items: [],
          lineStart,
          lineEnd,
          complex: true,
          inlineComment,
          quoteStyle: null,
          listStyle: null,
          listIndent: "  ",
        };
      } else {
        const items = [];
        let listIndent = null;
        let isSimpleBlockList = true;
        for (const cl of contLines) {
          const cTrim = cl.trim();
          if (!cTrim || cTrim.startsWith("#")) {
            isSimpleBlockList = false;
            break;
          }
          const dm = cl.match(/^([ \t]*)-\s*(.*)$/);
          if (!dm) {
            isSimpleBlockList = false;
            break;
          }
          const itemRaw = dm[2].trim();
          if (
            !itemRaw ||
            itemRaw.startsWith("{") ||
            itemRaw.startsWith("[") ||
            itemRaw.startsWith("|") ||
            itemRaw.startsWith(">") ||
            /^[^'":\s][^:]*:(?:\s|$)/.test(itemRaw) ||
            /[ \t]+#/.test(itemRaw)
          ) {
            isSimpleBlockList = false;
            break;
          }
          if (listIndent === null) listIndent = dm[1];
          items.push(parseSimpleScalar(itemRaw));
        }

        if (isSimpleBlockList && items.length > 0) {
          entry = {
            key: parsedKey.key,
            rawKey: parsedKey.rawKey,
            value: items.join(", "),
            type: "list",
            items,
            lineStart,
            lineEnd,
            complex: false,
            inlineComment,
            quoteStyle: null,
            listStyle: "block",
            listIndent: listIndent ?? "  ",
          };
        } else {
          entry = {
            key: parsedKey.key,
            rawKey: parsedKey.rawKey,
            value: "",
            type: "complex",
            items: [],
            lineStart,
            lineEnd,
            complex: true,
            inlineComment,
            quoteStyle: null,
            listStyle: null,
            listIndent: "  ",
          };
        }
      }
    } else if (valPart.startsWith("[") && valPart.endsWith("]")) {
      const arr = parseInlineArray(valPart);
      if (arr.ok) {
        entry = {
          key: parsedKey.key,
          rawKey: parsedKey.rawKey,
          value: arr.items.join(", "),
          type: "list",
          items: arr.items,
          lineStart,
          lineEnd,
          complex: false,
          inlineComment,
          quoteStyle: null,
          listStyle: "inline",
          listIndent: "  ",
        };
      } else {
        entry = {
          key: parsedKey.key,
          rawKey: parsedKey.rawKey,
          value: valPart,
          type: "complex",
          items: [],
          lineStart,
          lineEnd,
          complex: true,
          inlineComment,
          quoteStyle: null,
          listStyle: null,
          listIndent: "  ",
        };
      }
    } else if (valPart.startsWith("[")) {
      entry = {
        key: parsedKey.key,
        rawKey: parsedKey.rawKey,
        value: valPart,
        type: "complex",
        items: [],
        lineStart,
        lineEnd,
        complex: true,
        inlineComment,
        quoteStyle: null,
        listStyle: null,
        listIndent: "  ",
      };
    } else if (valPart.startsWith('"') && valPart.endsWith('"') && valPart.length >= 2) {
      entry = {
        key: parsedKey.key,
        rawKey: parsedKey.rawKey,
        value: unquoteDouble(valPart),
        type: "text",
        items: [],
        lineStart,
        lineEnd,
        complex: false,
        inlineComment,
        quoteStyle: '"',
        listStyle: null,
        listIndent: "  ",
      };
    } else if (valPart.startsWith("'") && valPart.endsWith("'") && valPart.length >= 2) {
      entry = {
        key: parsedKey.key,
        rawKey: parsedKey.rawKey,
        value: unquoteSingle(valPart),
        type: "text",
        items: [],
        lineStart,
        lineEnd,
        complex: false,
        inlineComment,
        quoteStyle: "'",
        listStyle: null,
        listIndent: "  ",
      };
    } else if (/^(?:true|false)$/i.test(valPart)) {
      entry = {
        key: parsedKey.key,
        rawKey: parsedKey.rawKey,
        value: valPart.toLowerCase() === "true",
        type: "boolean",
        items: [],
        lineStart,
        lineEnd,
        complex: false,
        inlineComment,
        quoteStyle: null,
        listStyle: null,
        listIndent: "  ",
      };
    } else if (DATE_RE.test(valPart)) {
      entry = {
        key: parsedKey.key,
        rawKey: parsedKey.rawKey,
        value: valPart,
        type: "date",
        items: [],
        lineStart,
        lineEnd,
        complex: false,
        inlineComment,
        quoteStyle: null,
        listStyle: null,
        listIndent: "  ",
      };
    } else if (NUMBER_RE.test(valPart) && Number.isFinite(Number(valPart))) {
      entry = {
        key: parsedKey.key,
        rawKey: parsedKey.rawKey,
        value: Number(valPart),
        type: "number",
        items: [],
        lineStart,
        lineEnd,
        complex: false,
        inlineComment,
        quoteStyle: null,
        listStyle: null,
        listIndent: "  ",
      };
    } else {
      entry = {
        key: parsedKey.key,
        rawKey: parsedKey.rawKey,
        value: valPart,
        type: "text",
        items: [],
        lineStart,
        lineEnd,
        complex: false,
        inlineComment,
        quoteStyle: null,
        listStyle: null,
        listIndent: "  ",
      };
    }

    entries.push(entry);
    i = lineEnd + 1;
  }

  return entries;
}

function quoteDouble(str) {
  const escaped = String(str)
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t");
  return `"${escaped}"`;
}

function quoteSingle(str) {
  return `'${String(str).replace(/'/g, "''")}'`;
}

function formatYamlKey(nextKey, fallbackKey) {
  const k = String(nextKey ?? "").trim() || String(fallbackKey || "property");
  if (/^[-?:,\[\]{}#&*!|>'"%@`\s]|:\s|[ \t]$/.test(k) || k.includes(":")) {
    return quoteDouble(k);
  }
  return k;
}

function needsYamlScalarQuotes(str) {
  if (!str) return false;
  if (/^\s|\s$/.test(str)) return true;
  if (/[\r\n]/.test(str)) return true;
  if (/:(?:[ \t]|$)|[ \t]#/.test(str)) return true;
  if (/^[-?:,\[\]{}#&*!|>'"%@`]/.test(str)) return true;
  return false;
}

function formatListItem(item) {
  const s = String(item ?? "").trim();
  if (!s) return '""';
  if (s.includes(",") || needsYamlScalarQuotes(s)) {
    return quoteDouble(s);
  }
  return s;
}

function formatScalarValue(nextValue, nextType, quoteStyle = null) {
  if (nextType === "boolean") {
    return nextValue ? "true" : "false";
  }
  if (nextType === "number") {
    const str = String(nextValue ?? "").trim();
    return str;
  }
  if (nextType === "date") {
    return String(nextValue ?? "").trim();
  }
  const str = String(nextValue ?? "");
  if (quoteStyle === '"') return quoteDouble(str);
  if (quoteStyle === "'") return quoteSingle(str);
  if (str === "") return "";
  if (needsYamlScalarQuotes(str)) return quoteDouble(str);
  return str;
}

function reassembleFrontmatter(openDelim, bodyLines, closeDelim, trailingLines, eol) {
  return [openDelim, ...bodyLines, closeDelim, ...trailingLines].join(eol);
}

/**
 * Replaces only the lines belonging to `entryIndex` while preserving all untouched lines,
 * comments, blank lines, quotes, and delimiters byte-for-byte.
 */
export function patchFrontmatterProperty(raw, entryIndex, nextKey, nextValue, nextType = null) {
  const body = extractFrontmatterBody(raw);
  if (!body.valid) return raw;

  const entries = parseFrontmatterEntries(raw);
  const entry = entries[entryIndex];
  if (!entry || entry.complex) return raw;

  const trimmedKey = String(nextKey ?? "").trim();
  const rawKey =
    !trimmedKey || trimmedKey === entry.key
      ? entry.rawKey
      : formatYamlKey(trimmedKey, entry.key);
  const targetType = nextType || entry.type;
  const comment = entry.inlineComment || "";

  let replacementLines;
  if (targetType === "list") {
    const items = Array.isArray(nextValue)
      ? nextValue.map((x) => String(x ?? "").trim()).filter(Boolean)
      : String(nextValue ?? "")
          .split(",")
          .map((x) => x.trim())
          .filter(Boolean);
    if (entry.listStyle === "block" && items.length > 0) {
      const indent = entry.listIndent ?? "  ";
      replacementLines = [
        `${rawKey}:${comment}`,
        ...items.map((item) => `${indent}- ${formatListItem(item)}`),
      ];
    } else {
      replacementLines = [
        `${rawKey}: [${items.map(formatListItem).join(", ")}]${comment}`,
      ];
    }
  } else {
    const formattedVal = formatScalarValue(nextValue, targetType, entry.quoteStyle);
    replacementLines = [
      formattedVal === "" ? `${rawKey}:${comment}` : `${rawKey}: ${formattedVal}${comment}`,
    ];
  }

  const nextBody = body.bodyLines.slice();
  nextBody.splice(entry.lineStart, entry.lineEnd - entry.lineStart + 1, ...replacementLines);
  return reassembleFrontmatter(
    body.openDelim,
    nextBody,
    body.closeDelim,
    body.trailingLines,
    body.eol
  );
}

/**
 * Inserts a new `key: value` property line right before `closeDelim` (or constructs a new
 * `---\nkey: value\n---` frontmatter block when `raw` is empty or invalid).
 */
export function addFrontmatterProperty(raw, key = "property", value = "") {
  const formattedKey = formatYamlKey(key, "property");
  let formattedVal = "";
  if (Array.isArray(value)) {
    const items = value.map((x) => String(x ?? "").trim()).filter(Boolean);
    formattedVal = `[${items.map(formatListItem).join(", ")}]`;
  } else if (typeof value === "boolean") {
    formattedVal = value ? "true" : "false";
  } else if (typeof value === "number" && Number.isFinite(value)) {
    formattedVal = String(value);
  } else {
    formattedVal = formatScalarValue(String(value ?? ""), "text", null);
  }
  const newLine = formattedVal === "" ? `${formattedKey}:` : `${formattedKey}: ${formattedVal}`;

  const body = extractFrontmatterBody(raw);
  if (!body.valid) {
    return ["---", newLine, "---"].join("\n");
  }

  const nextBody = body.bodyLines.slice();
  nextBody.push(newLine);
  return reassembleFrontmatter(
    body.openDelim,
    nextBody,
    body.closeDelim,
    body.trailingLines,
    body.eol
  );
}

/**
 * Deletes only the lines belonging to `entryIndex`, leaving all surrounding comments,
 * blank lines, other properties, and outer delimiters intact.
 */
export function removeFrontmatterProperty(raw, entryIndex) {
  const body = extractFrontmatterBody(raw);
  if (!body.valid) return raw;

  const entries = parseFrontmatterEntries(raw);
  const entry = entries[entryIndex];
  if (!entry) return raw;

  const nextBody = body.bodyLines.slice();
  nextBody.splice(entry.lineStart, entry.lineEnd - entry.lineStart + 1);
  return reassembleFrontmatter(
    body.openDelim,
    nextBody,
    body.closeDelim,
    body.trailingLines,
    body.eol
  );
}
