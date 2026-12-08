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

const MERMAID_OPENER_RE =
  /^\s*(?:(?:graph|flowchart)\s+(?:TD|TB|BT|RL|LR)\b|(?:sequenceDiagram|classDiagram|stateDiagram(?:-v2)?|erDiagram|gantt|pie\b|mindmap|gitGraph|journey|quadrantChart)\b)/;

const OUTER_MARKDOWN_BLOCK_RE =
  /^(?:[ \t]{0,3}#{1,6}[ \t]+\S|[ \t]*\d+[.)][ \t]+\S|[ \t]*[-*+][ \t]+\S|[ \t]{0,3}>(?:[ \t]|$)|[ \t]{0,3}(?:---+|\*\*\*+|___+)[ \t]*$|[ \t]{0,3}(?:`{3,}|~{3,})|[ \t]*\$\$|[ \t]*\|.+\|[ \t]*$)/;

const MERMAID_BODY_CONTINUATION_RE =
  /(?:-->|-\.->|==>|<-->|<==>|->>|-->>|--x|-x|--o|-o|---)|\b(?:subgraph|end|participant|actor|loop|alt|else|opt|par|and|rect|note|activate|deactivate|classDef|class|style|linkStyle|click|section|direction|title|dateFormat|axisFormat|state)\b|^\s*%%|^\s+\S/;

function parseFenceOpenLine(line) {
  const match = String(line || "").match(/^[ \t]{0,3}(`{3,}|~{3,})(.*)$/);
  if (!match) return null;
  const marker = match[1];
  const ch = marker[0];
  if (ch === "`" && match[2].includes("`")) return null;
  return { ch, len: marker.length };
}

function isFenceCloseLine(line, fence) {
  const match = String(line || "").match(/^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/);
  if (!match) return false;
  return match[1][0] === fence.ch && match[1].length >= fence.len;
}

function maxBacktickRun(lines) {
  let maxRun = 0;
  for (const line of lines) {
    let run = 0;
    for (let i = 0; i < line.length; i += 1) {
      if (line[i] === "`") {
        run += 1;
        if (run > maxRun) maxRun = run;
      } else {
        run = 0;
      }
    }
  }
  return maxRun;
}

/**
 * Wraps bare `mermaid\n<diagram opener>...` blocks (often produced when copying from rendered chat UIs)
 * in fenced ```mermaid blocks while leaving existing fenced code blocks and ordinary prose untouched.
 */
export function normalizeBareMermaidBlocks(rawMd) {
  const normalized = String(rawMd || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (!normalized) return "";

  const lines = normalized.split("\n");
  const out = [];
  let activeFence = null;
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (activeFence) {
      out.push(line);
      if (isFenceCloseLine(line, activeFence)) {
        activeFence = null;
      }
      i += 1;
      continue;
    }

    const fenceOpen = parseFenceOpenLine(line);
    if (fenceOpen) {
      activeFence = fenceOpen;
      out.push(line);
      i += 1;
      continue;
    }

    if (
      line.trim().toLowerCase() === "mermaid" &&
      i + 1 < lines.length &&
      MERMAID_OPENER_RE.test(lines[i + 1])
    ) {
      const body = [lines[i + 1]];
      let j = i + 2;

      while (j < lines.length) {
        const cur = lines[j];
        if (cur.trim() === "") {
          let k = j + 1;
          while (k < lines.length && lines[k].trim() === "") {
            k += 1;
          }
          if (k >= lines.length) {
            break;
          }
          const nextNonBlank = lines[k];
          if (
            !OUTER_MARKDOWN_BLOCK_RE.test(nextNonBlank) &&
            MERMAID_BODY_CONTINUATION_RE.test(nextNonBlank)
          ) {
            while (j < k) {
              body.push(lines[j]);
              j += 1;
            }
            continue;
          }
          break;
        }
        if (OUTER_MARKDOWN_BLOCK_RE.test(cur)) {
          break;
        }
        body.push(cur);
        j += 1;
      }

      while (body.length > 0 && body[body.length - 1].trim() === "") {
        body.pop();
      }

      const fenceLen = Math.max(3, maxBacktickRun(body) + 1);
      const fence = "`".repeat(fenceLen);
      out.push(`${fence}mermaid`, ...body, fence);
      i = j;
      continue;
    }

    out.push(line);
    i += 1;
  }

  return out.join("\n");
}

/**
 * Returns true when clipboard plain text should be parsed into structured Markdown blocks
 * instead of inserted inline into a single paragraph.
 */
export function shouldParseMarkdownPaste(plain, isCurrentBlockEmpty = false) {
  const normalized = String(plain || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (!normalized.trim()) return false;

  if (normalized.includes("\n")) {
    if (/\n[ \t]*\n/.test(normalized)) return true;
    if (/^[ \t]{0,3}#{1,6}[ \t]+\S/m.test(normalized)) return true;
    if (/^[ \t]*[-*+][ \t]+\[[ xX]\](?:[ \t]|$)/m.test(normalized)) return true;
    if (/^[ \t]*[-*+][ \t]+\S/m.test(normalized)) return true;
    if (/^[ \t]*\d+[.)][ \t]+\S/m.test(normalized)) return true;
    if (/^[ \t]{0,3}>(?:[ \t]|$)/m.test(normalized)) return true;
    if (/^[ \t]{0,3}(?:---+|___+|\*\*\*+)[ \t]*$/m.test(normalized)) return true;
    if (/^[ \t]{0,3}(?:`{3,}|~{3,})/m.test(normalized)) return true;
    if (/^[ \t]*\$\$/m.test(normalized)) return true;
    if (/^[ \t]*\|.+\|[ \t]*$/m.test(normalized)) return true;
    if (normalizeBareMermaidBlocks(normalized) !== normalized) return true;
    return false;
  }

  if (!isCurrentBlockEmpty) return false;
  const trimmed = normalized.trim();
  if (/^#{1,6}[ \t]+\S/.test(trimmed)) return true;
  if (/^[-*+][ \t]+\[[ xX]\](?:[ \t]|$)/.test(trimmed)) return true;
  if (/^[-*+][ \t]+\S/.test(trimmed)) return true;
  if (/^\d+[.)][ \t]+\S/.test(trimmed)) return true;
  if (/^>[ \t]+\S/.test(trimmed)) return true;
  if (/^(?:---+|\*\*\*+|___+)$/.test(trimmed)) return true;
  if (/^\$\$/.test(trimmed)) return true;
  if (/^(?:`{3,}|~{3,})/.test(trimmed)) return true;
  return false;
}
