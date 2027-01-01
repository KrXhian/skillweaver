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

const ROOT = path.resolve(import.meta.dirname, "..", "..");

function walkJsFiles(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (ent.name === "vendor") continue;
      walkJsFiles(full, out);
    } else if (ent.isFile() && ent.name.endsWith(".js") && !ent.name.endsWith(".test.js")) {
      out.push(full);
    }
  }
  return out;
}

function snakeToCamel(name) {
  return name.replace(/_([a-z0-9])/g, (_, ch) => ch.toUpperCase());
}

function parseRegisteredCommands() {
  const libPath = path.join(ROOT, "core-engine", "src", "lib.rs");
  const libText = fs.readFileSync(libPath, "utf8");
  const blockMatch = libText.match(/tauri::generate_handler!\[([\s\S]*?)\]/);
  assert.ok(blockMatch, "Could not locate tauri::generate_handler! in core-engine/src/lib.rs");
  const entries = [];
  const re = /commands::([a-z0-9_]+)::([a-z0-9_]+)/g;
  let m;
  while ((m = re.exec(blockMatch[1])) !== null) {
    entries.push({ mod: m[1], fnName: m[2] });
  }
  assert.ok(entries.length > 50, `Expected >50 commands, got ${entries.length}`);

  const fileCache = new Map();
  const commands = new Map();

  for (const { mod, fnName } of entries) {
    const modPath = path.join(ROOT, "core-engine", "src", "commands", `${mod}.rs`);
    if (!fileCache.has(modPath)) {
      fileCache.set(modPath, fs.readFileSync(modPath, "utf8"));
    }
    const src = fileCache.get(modPath);
    const fnRe = new RegExp(`#\\[tauri::command[^\\]]*\\](?:\\s*#\\[[^\\]]*\\])*\\s*(?:pub\\s+)?(?:async\\s+)?fn\\s+${fnName}\\s*\\(`);
    const fm = fnRe.exec(src);
    assert.ok(fm, `Could not find #[tauri::command] fn ${fnName} in commands/${mod}.rs`);

    const paramsStart = fm.index + fm[0].length;
    let depth = 1;
    let idx = paramsStart;
    while (idx < src.length && depth > 0) {
      const ch = src[idx];
      if (ch === "(") depth += 1;
      else if (ch === ")") depth -= 1;
      idx += 1;
    }
    const paramsRaw = src.slice(paramsStart, idx - 1);

    // Split top-level parameters on commas outside <> () [].
    const parts = [];
    let cur = "";
    let aDepth = 0;
    let pDepth = 0;
    let bDepth = 0;
    for (let i = 0; i < paramsRaw.length; i += 1) {
      const ch = paramsRaw[i];
      if (ch === "<") aDepth += 1;
      else if (ch === ">") aDepth = Math.max(0, aDepth - 1);
      else if (ch === "(") pDepth += 1;
      else if (ch === ")") pDepth = Math.max(0, pDepth - 1);
      else if (ch === "[") bDepth += 1;
      else if (ch === "]") bDepth = Math.max(0, bDepth - 1);
      if (ch === "," && aDepth === 0 && pDepth === 0 && bDepth === 0) {
        if (cur.trim()) parts.push(cur.trim());
        cur = "";
      } else {
        cur += ch;
      }
    }
    if (cur.trim()) parts.push(cur.trim());

    const allowed = new Set();
    const required = new Set();
    for (const part of parts) {
      // Strip comments
      const clean = part.replace(/\/\/[^\n]*/g, "").trim();
      if (!clean) continue;
      const colonIdx = clean.indexOf(":");
      if (colonIdx === -1) continue;
      const namePart = clean.slice(0, colonIdx).trim().replace(/^mut\s+/, "");
      const typePart = clean.slice(colonIdx + 1).trim();
      if (
        /\b(?:tauri::)?(?:State|AppHandle|WebviewWindow|Window|Channel)\b/.test(typePart) ||
        /^State</.test(typePart) ||
        /^AppHandle\b/.test(typePart) ||
        /^WebviewWindow\b/.test(typePart) ||
        /^Window\b/.test(typePart)
      ) {
        continue;
      }
      const camel = snakeToCamel(namePart);
      allowed.add(camel);
      if (!/^Option\s*</.test(typePart)) {
        required.add(camel);
      }
    }
    commands.set(fnName, { mod, allowed, required });
  }
  return commands;
}

function skipString(text, start) {
  const quote = text[start];
  let i = start + 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (quote === "`" && ch === "$" && text[i + 1] === "{") {
      i += 2;
      let d = 1;
      while (i < text.length && d > 0) {
        if (text[i] === "'" || text[i] === '"' || text[i] === "`") {
          i = skipString(text, i);
          continue;
        }
        if (text[i] === "{") d += 1;
        else if (text[i] === "}") d -= 1;
        i += 1;
      }
      continue;
    }
    if (ch === quote) return i + 1;
    i += 1;
  }
  return i;
}

function skipComment(text, start) {
  if (text[start] === "/" && text[start + 1] === "/") {
    const nl = text.indexOf("\n", start + 2);
    return nl === -1 ? text.length : nl + 1;
  }
  if (text[start] === "/" && text[start + 1] === "*") {
    const end = text.indexOf("*/", start + 2);
    return end === -1 ? text.length : end + 2;
  }
  return start;
}

function parseObjectKeys(objText) {
  // Returns null if spread syntax (...) is present at top level.
  const keys = [];
  let i = 1; // skip opening '{'
  const end = objText.length - 1; // before closing '}'
  while (i < end) {
    while (i < end && /\s/.test(objText[i])) i += 1;
    if (i < end && objText[i] === "/" && (objText[i + 1] === "/" || objText[i + 1] === "*")) {
      i = skipComment(objText, i);
      continue;
    }
    if (i >= end) break;
    if (objText.slice(i, i + 3) === "...") return null;

    let key = null;
    if (objText[i] === '"' || objText[i] === "'") {
      const stop = skipString(objText, i);
      key = objText.slice(i + 1, stop - 1);
      i = stop;
    } else if (/[A-Za-z_$]/.test(objText[i])) {
      let j = i;
      while (j < end && /[A-Za-z0-9_$]/.test(objText[j])) j += 1;
      key = objText.slice(i, j);
      i = j;
    } else {
      i += 1;
      continue;
    }
    if (key) keys.push(key);

    // Advance to next top-level comma.
    let pDepth = 0;
    let bDepth = 0;
    let cDepth = 0;
    while (i < end) {
      const ch = objText[i];
      if (ch === "'" || ch === '"' || ch === "`") {
        i = skipString(objText, i);
        continue;
      }
      if (ch === "/" && (objText[i + 1] === "/" || objText[i + 1] === "*")) {
        i = skipComment(objText, i);
        continue;
      }
      if (ch === "(") pDepth += 1;
      else if (ch === ")") pDepth = Math.max(0, pDepth - 1);
      else if (ch === "[") bDepth += 1;
      else if (ch === "]") bDepth = Math.max(0, bDepth - 1);
      else if (ch === "{") cDepth += 1;
      else if (ch === "}") cDepth = Math.max(0, cDepth - 1);
      else if (ch === "," && pDepth === 0 && bDepth === 0 && cDepth === 0) {
        i += 1;
        break;
      }
      i += 1;
    }
  }
  return keys;
}

function lineNumberAt(text, index) {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

test("IPC contract: every invoke(name, {...}) in ui/ matches Rust #[tauri::command] parameters", () => {
  const commands = parseRegisteredCommands();
  const uiDir = path.join(ROOT, "ui");
  const files = walkJsFiles(uiDir);
  const re = /(?:tauriInvoke|\binvoke)\s*\(\s*(["'`])([a-z0-9_]+)\1/g;
  const errors = [];
  let checkedCalls = 0;

  for (const file of files) {
    const rel = path.relative(ROOT, file).replace(/\\/g, "/");
    const text = fs.readFileSync(file, "utf8");
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      const cmdName = m[2];
      const line = lineNumberAt(text, m.index);
      const spec = commands.get(cmdName);
      if (!spec) {
        errors.push(`${rel}:${line} invoke("${cmdName}"): command is not registered in generate_handler!`);
        continue;
      }
      let pos = m.index + m[0].length;
      while (pos < text.length && /\s/.test(text[pos])) pos += 1;
      if (text[pos] === ")") {
        checkedCalls += 1;
        for (const req of spec.required) {
          errors.push(`${rel}:${line} invoke("${cmdName}"): missing required arg "${req}"`);
        }
        continue;
      }
      if (text[pos] !== ",") continue;
      pos += 1;
      while (pos < text.length && /\s/.test(text[pos])) pos += 1;
      if (text[pos] !== "{") {
        // Dynamic object variable passed; skip key validation.
        continue;
      }
      let depth = 1;
      let j = pos + 1;
      while (j < text.length && depth > 0) {
        const ch = text[j];
        if (ch === "'" || ch === '"' || ch === "`") {
          j = skipString(text, j);
          continue;
        }
        if (ch === "/" && (text[j + 1] === "/" || text[j + 1] === "*")) {
          j = skipComment(text, j);
          continue;
        }
        if (ch === "{") depth += 1;
        else if (ch === "}") depth -= 1;
        j += 1;
      }
      const objText = text.slice(pos, j);
      const keys = parseObjectKeys(objText);
      if (keys === null) continue; // contains spread
      checkedCalls += 1;
      const keySet = new Set(keys);
      for (const k of keys) {
        if (!spec.allowed.has(k)) {
          errors.push(
            `${rel}:${line} invoke("${cmdName}"): unknown arg "${k}" (allowed: ${Array.from(spec.allowed).sort().join(", ") || "none"})`
          );
        }
      }
      for (const req of spec.required) {
        if (!keySet.has(req)) {
          errors.push(`${rel}:${line} invoke("${cmdName}"): missing required arg "${req}"`);
        }
      }
    }
  }

  assert.ok(checkedCalls > 100, `Expected >100 checked invoke calls, got ${checkedCalls}`);
  assert.equal(errors.length, 0, `IPC contract mismatches (${errors.length}):\n${errors.join("\n")}`);
});
