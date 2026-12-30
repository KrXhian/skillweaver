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

/**
 * Deterministic inline Markdown <-> DOM codec for Skillweaver blocks.
 * Supports bold (**text**), italic (*text*), strikethrough (~~text~~),
 * inline code (`code`), ==highlight==, currency-safe inline math ($...$),
 * <span data-color/bg="..."> inline colors, [[wikilinks]], and [label](target.md).
 */

import { findInlineMathEnd, isKatexReady, renderMathToHtml } from "./math.js";

export const BLOCK_COLORS = [
  "gray",
  "brown",
  "orange",
  "yellow",
  "green",
  "blue",
  "purple",
  "pink",
  "red",
];

const VALID_COLOR_SET = new Set(BLOCK_COLORS);

export function isValidColorName(name) {
  return typeof name === "string" && VALID_COLOR_SET.has(name);
}

function findMatchingSpanClose(text, startIdx) {
  let depth = 1;
  let pos = startIdx;
  while (pos < text.length) {
    const closeIdx = text.indexOf("</span>", pos);
    if (closeIdx === -1) return -1;
    let openIdx = text.indexOf("<span", pos);
    while (openIdx !== -1 && openIdx < closeIdx) {
      const nextCh = text[openIdx + 5];
      if (nextCh === ">" || nextCh === " " || nextCh === "\t" || nextCh === "\n") {
        break;
      }
      openIdx = text.indexOf("<span", openIdx + 5);
    }
    if (openIdx !== -1 && openIdx < closeIdx) {
      depth += 1;
      pos = openIdx + 5;
    } else {
      depth -= 1;
      if (depth === 0) return closeIdx;
      pos = closeIdx + 7;
    }
  }
  return -1;
}

export function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function cleanTargetKey(raw) {
  const noAnchor = String(raw || "").split("#")[0].trim().replace(/\\/g, "/");
  return noAnchor.replace(/^\.\//, "").replace(/^\//, "").replace(/\.md$/i, "").toLowerCase();
}

export function buildPageLookup(pages = []) {
  const targets = new Set();
  const titles = new Set();
  for (const p of pages) {
    targets.add(cleanTargetKey(p.link_target));
    titles.add(p.title.toLowerCase());
  }
  return {
    has(target) {
      const key = cleanTargetKey(target);
      if (!key) return false;
      if (targets.has(key)) return true;
      const base = key.split("/").pop();
      return titles.has(base);
    },
  };
}

export function displayNameForLink(target, label) {
  if (label && label.trim()) return label.trim();
  const raw = String(target || "").trim().replace(/\\/g, "/");
  const [pagePart, anchorPart] = raw.split("#");
  const base = (pagePart.split("/").pop() || pagePart).replace(/\.md$/i, "");
  if (anchorPart) {
    if (anchorPart.startsWith("^")) {
      return base ? `${base} §` : "Block link";
    }
    return base ? `${base} #${anchorPart}` : `#${anchorPart}`;
  }
  return base;
}

export function createPageLinkElement(target, label = "", exists = true) {
  const span = document.createElement("span");
  span.className = exists ? "page-link" : "page-link page-link-missing";
  span.setAttribute("contenteditable", "false");
  span.spellcheck = false;
  span.setAttribute("spellcheck", "false");
  span.dataset.target = target;
  if (label) {
    span.dataset.label = label;
  }
  span.textContent = displayNameForLink(target, label);
  return span;
}

export function createInlineMathElement(latex) {
  const raw = String(latex || "");
  const span = document.createElement("span");
  span.className = "sw-inline-math";
  span.setAttribute("contenteditable", "false");
  span.spellcheck = false;
  span.setAttribute("spellcheck", "false");
  span.dataset.latex = raw;
  span.setAttribute("aria-label", raw);
  const renderSlot = document.createElement("span");
  renderSlot.className = "sw-inline-math-render";
  if (isKatexReady()) {
    renderSlot.innerHTML = renderMathToHtml(raw, false);
    span.dataset.mathRendered = "1";
    span.classList.add("is-katex-ready");
  } else {
    renderSlot.textContent = raw;
  }
  span.appendChild(renderSlot);
  return span;
}

function renderInlineMathHtml(latex) {
  const raw = String(latex || "");
  const esc = escapeHtml(raw);
  if (isKatexReady()) {
    const rendered = renderMathToHtml(raw, false);
    return `<span class="sw-inline-math is-katex-ready" contenteditable="false" spellcheck="false" data-latex="${esc}" data-math-rendered="1" aria-label="${esc}"><span class="sw-inline-math-render">${rendered}</span></span>`;
  }
  return `<span class="sw-inline-math" contenteditable="false" spellcheck="false" data-latex="${esc}" aria-label="${esc}"><span class="sw-inline-math-render">${esc}</span></span>`;
}

function renderLinkHtml(target, label, pageLookup) {
  const exists = !pageLookup || pageLookup.has(target);
  const cls = exists ? "page-link" : "page-link page-link-missing";
  const labelAttr = label ? ` data-label="${escapeHtml(label)}"` : "";
  const display = escapeHtml(displayNameForLink(target, label));
  return `<span class="${cls}" contenteditable="false" spellcheck="false" data-target="${escapeHtml(target)}"${labelAttr}>${display}</span>`;
}

export const GIANT_CHUNK_CHARS = 4096;

function chunkPlainRun(rawRun, escape = true) {
  if (rawRun.length <= GIANT_CHUNK_CHARS) {
    return escape ? escapeHtml(rawRun) : rawRun;
  }
  const chunks = [];
  let pos = 0;
  const len = rawRun.length;
  while (pos < len) {
    let end = Math.min(len, pos + GIANT_CHUNK_CHARS);
    if (end < len) {
      const prevCode = rawRun.charCodeAt(end - 1);
      const nextCode = rawRun.charCodeAt(end);
      if (prevCode >= 0xd800 && prevCode <= 0xdbff && nextCode >= 0xdc00 && nextCode <= 0xdfff) {
        end += 1;
      }
    }
    const slice = rawRun.slice(pos, end);
    chunks.push(`<span class="sw-giant-chunk">${escape ? escapeHtml(slice) : slice}</span>`);
    pos = end;
  }
  return chunks.join("");
}

function skipInlineCodeEnd(text, pos, len) {
  if (text[pos] !== "`" || text[pos + 1] === "`") return pos + 1;
  const close = text.indexOf("`", pos + 1);
  if (close === -1) return pos + 1;
  const nl = text.indexOf("\n", pos + 1);
  if (nl !== -1 && nl < close) return pos + 1;
  return close + 1;
}

function splitEdgeSpaces(str) {
  const s = String(str || "");
  let start = 0;
  let end = s.length;
  while (start < end) {
    const c = s.charCodeAt(start);
    if (c === 32 || c === 9 || c === 160) start += 1;
    else break;
  }
  while (end > start) {
    const c = s.charCodeAt(end - 1);
    if (c === 32 || c === 9 || c === 160) end -= 1;
    else break;
  }
  return {
    lead: s.slice(0, start),
    core: s.slice(start, end),
    trail: s.slice(end),
  };
}

function findBoldClose(text, startIdx, len) {
  let j = startIdx;
  let hasOpenSingle = false;
  while (j < len && text[j] !== "\n") {
    const ch = text[j];
    if (ch === "`") {
      j = skipInlineCodeEnd(text, j, len);
      continue;
    }
    if (ch !== "*") {
      j += 1;
      continue;
    }
    let runEnd = j + 1;
    while (runEnd < len && text[runEnd] === "*") runEnd += 1;
    const runLen = runEnd - j;
    const prevCh = j > 0 ? text[j - 1] : " ";
    const nextCh = runEnd < len ? text[runEnd] : " ";
    const prevNotSpace = prevCh !== " " && prevCh !== "\t" && prevCh !== "\n";
    const nextNotSpace = nextCh !== " " && nextCh !== "\t" && nextCh !== "\n";
    if (runLen === 1) {
      if (hasOpenSingle && prevNotSpace) {
        hasOpenSingle = false;
      } else if (!hasOpenSingle && nextNotSpace) {
        hasOpenSingle = true;
      }
      j = runEnd;
      continue;
    }
    if (runLen === 2) {
      if (j > startIdx) {
        return { closeIdx: j, endAfter: runEnd, hadUnclosedSingle: hasOpenSingle, lineEnd: -1 };
      }
      j = runEnd;
      continue;
    }
    if (runLen === 3) {
      if (j > startIdx) {
        if (hasOpenSingle && prevNotSpace) {
          return { closeIdx: j + 1, endAfter: runEnd, hadUnclosedSingle: false, lineEnd: -1 };
        }
        return { closeIdx: j, endAfter: j + 2, hadUnclosedSingle: hasOpenSingle, lineEnd: -1 };
      }
      j = runEnd;
      continue;
    }
    if (j > startIdx) {
      if (hasOpenSingle && prevNotSpace) {
        return { closeIdx: j + 1, endAfter: j + 3, hadUnclosedSingle: false, lineEnd: -1 };
      }
      return { closeIdx: j, endAfter: j + 2, hadUnclosedSingle: hasOpenSingle, lineEnd: -1 };
    }
    j = runEnd;
  }
  return { closeIdx: -1, endAfter: -1, hadUnclosedSingle: false, lineEnd: j };
}

function findItalicClose(text, startIdx, len, insideBold) {
  let j = startIdx;
  let openBoldInside = false;
  let sawTripleOrMore = false;
  while (j < len && text[j] !== "\n") {
    const ch = text[j];
    if (ch === "`") {
      j = skipInlineCodeEnd(text, j, len);
      continue;
    }
    if (ch !== "*") {
      j += 1;
      continue;
    }
    let runEnd = j + 1;
    while (runEnd < len && text[runEnd] === "*") runEnd += 1;
    const runLen = runEnd - j;
    const prevCh = j > 0 ? text[j - 1] : " ";
    const nextCh = runEnd < len ? text[runEnd] : " ";
    const prevNotSpace = prevCh !== " " && prevCh !== "\t" && prevCh !== "\n";
    const nextNotSpace = nextCh !== " " && nextCh !== "\t" && nextCh !== "\n";
    if (runLen === 1) {
      if (j > startIdx && prevNotSpace) {
        return { closeIdx: j, lineEnd: -1, sawTripleOrMore };
      }
      j = runEnd;
      continue;
    }
    if (runLen === 2) {
      if (!insideBold) {
        if (!openBoldInside && nextNotSpace) {
          openBoldInside = true;
        } else if (openBoldInside) {
          openBoldInside = false;
        }
      }
      j = runEnd;
      continue;
    }
    sawTripleOrMore = true;
    if (j > startIdx && prevNotSpace) {
      if (!insideBold && openBoldInside) {
        return {
          closeIdx: runLen === 3 ? runEnd - 1 : j + 2,
          lineEnd: -1,
          sawTripleOrMore,
        };
      }
      return { closeIdx: j, lineEnd: -1, sawTripleOrMore };
    }
    j = runEnd;
  }
  return { closeIdx: -1, lineEnd: j, sawTripleOrMore };
}

function tokenizeInline(
  text,
  pageLookup,
  insideBold = false,
  insideItalic = false,
  insideStrike = false,
  chunkGiantRuns = false
) {
  const parts = [];
  let i = 0;
  const len = text.length;
  let noBoldCloseBefore = -1;
  let noItalicCloseBefore = -1;

  while (i < len) {
    const ch = text[i];

    // Newline -> <br>
    if (ch === "\n") {
      parts.push("<br>");
      i += 1;
      continue;
    }

    // Inline code: `...` (never turn consecutive backticks like `` or ``` into empty <code> pills)
    if (ch === "`") {
      if (text[i + 1] === "`") {
        let tickEnd = i + 2;
        while (tickEnd < len && text[tickEnd] === "`") {
          tickEnd += 1;
        }
        parts.push(escapeHtml(text.slice(i, tickEnd)));
        i = tickEnd;
        continue;
      }
      const close = text.indexOf("`", i + 1);
      if (close !== -1) {
        const codeContent = text.slice(i + 1, close);
        if (codeContent.length > 0 && !codeContent.includes("\n")) {
          const codeHtml = chunkGiantRuns && codeContent.length > GIANT_CHUNK_CHARS
            ? chunkPlainRun(codeContent, true)
            : escapeHtml(codeContent);
          parts.push(`<code class="inline-code" spellcheck="false">${codeHtml}</code>`);
          i = close + 1;
          continue;
        }
      }
    }

    // Wikilink: [[target]] or [[target|label]]
    if (ch === "[" && text[i + 1] === "[") {
      const close = text.indexOf("]]", i + 2);
      if (close !== -1) {
        const inner = text.slice(i + 2, close);
        if (!inner.includes("\n") && inner.trim().length > 0) {
          const pipeIdx = inner.indexOf("|");
          const target = (pipeIdx === -1 ? inner : inner.slice(0, pipeIdx)).trim();
          const label = pipeIdx === -1 ? "" : inner.slice(pipeIdx + 1).trim();
          if (target) {
            parts.push(renderLinkHtml(target, label, pageLookup));
            i = close + 2;
            continue;
          }
        }
      }
    }

    // Relative Markdown link: [label](target.md)
    if (ch === "[" && (i === 0 || text[i - 1] !== "!")) {
      const closeBracket = text.indexOf("]", i + 1);
      if (closeBracket !== -1 && text[closeBracket + 1] === "(") {
        const closeParen = text.indexOf(")", closeBracket + 2);
        if (closeParen !== -1) {
          const label = text.slice(i + 1, closeBracket).trim();
          const href = text.slice(closeBracket + 2, closeParen).trim();
          const lower = href.toLowerCase();
          if (
            href &&
            !href.includes("\n") &&
            !lower.startsWith("http://") &&
            !lower.startsWith("https://") &&
            !lower.startsWith("mailto:") &&
            !href.startsWith("#")
          ) {
            const cleanHref = href.replace(/\.md$/i, "");
            const defaultDisplay = displayNameForLink(cleanHref, "");
            const customLabel = label && label !== defaultDisplay ? label : "";
            parts.push(renderLinkHtml(cleanHref, customLabel, pageLookup));
            i = closeParen + 1;
            continue;
          }
        }
      }
    }

    // Escaped dollar: \$ -> literal $ without triggering math mode
    if (ch === "\\" && text[i + 1] === "$") {
      parts.push(`<span class="sw-escaped-dollar">$</span>`);
      i += 2;
      continue;
    }

    // Inline math: $...$ (currency-safe; never consume double $$)
    if (ch === "$") {
      if (text[i + 1] === "$") {
        parts.push("$$");
        i += 2;
        continue;
      }
      const mathClose = findInlineMathEnd(text, i);
      if (mathClose !== -1) {
        const latex = text.slice(i + 1, mathClose);
        parts.push(renderInlineMathHtml(latex));
        i = mathClose + 1;
        continue;
      }
    }

    // Highlight: ==...==
    if (ch === "=" && text[i + 1] === "=") {
      const close = text.indexOf("==", i + 2);
      if (close > i + 2) {
        const inner = text.slice(i + 2, close);
        if (!inner.includes("\n")) {
          parts.push(`<mark class="inline-highlight">${tokenizeInline(inner, pageLookup, insideBold, insideItalic, insideStrike, chunkGiantRuns)}</mark>`);
          i = close + 2;
          continue;
        }
      }
    }

    // Strikethrough: ~~...~~
    if (!insideStrike && ch === "~" && text[i + 1] === "~" && text[i + 2] !== "~") {
      const close = text.indexOf("~~", i + 2);
      if (close > i + 2 && text[close + 2] !== "~") {
        const inner = text.slice(i + 2, close);
        if (!inner.includes("\n") && inner.trim().length > 0) {
          parts.push(`<del>${tokenizeInline(inner, pageLookup, insideBold, insideItalic, true, chunkGiantRuns)}</del>`);
          i = close + 2;
          continue;
        }
      }
    }

    // Literal runs of 4+ asterisks (never open bold/italic)
    if (ch === "*" && text[i + 1] === "*" && text[i + 2] === "*" && text[i + 3] === "*") {
      let starEnd = i + 4;
      while (starEnd < len && text[starEnd] === "*") starEnd += 1;
      parts.push(text.slice(i, starEnd));
      i = starEnd;
      continue;
    }

    // Bold: **...** (and triple-star ***...*** disambiguation)
    if (!insideBold && ch === "*" && text[i + 1] === "*") {
      const openAfter = i + 2 < len ? text[i + 2] : " ";
      if (openAfter !== " " && openAfter !== "\t" && openAfter !== "\n" && i >= noBoldCloseBefore) {
        const boldMatch = findBoldClose(text, i + 2, len);
        if (boldMatch.closeIdx === -1) {
          noBoldCloseBefore = boldMatch.lineEnd;
        } else {
          const isTripleOpener = !insideItalic && text[i + 2] === "*" && text[i + 3] !== "*";
          if (isTripleOpener && boldMatch.closeIdx > i + 2 && boldMatch.hadUnclosedSingle) {
            const italicRes = findItalicClose(text, i + 1, len, false);
            if (italicRes.closeIdx > i + 1) {
              const inner = text.slice(i + 1, italicRes.closeIdx);
              parts.push(`<em>${tokenizeInline(inner, pageLookup, insideBold, true, insideStrike, chunkGiantRuns)}</em>`);
              i = italicRes.closeIdx + 1;
              continue;
            }
          }
          if (boldMatch.closeIdx > i + 2) {
            const inner = text.slice(i + 2, boldMatch.closeIdx);
            parts.push(`<strong>${tokenizeInline(inner, pageLookup, true, insideItalic, insideStrike, chunkGiantRuns)}</strong>`);
            i = boldMatch.endAfter;
            continue;
          }
        }
      }
    }

    // Italic: *...*
    if (!insideItalic && ch === "*" && text[i + 1] !== "*" && i + 1 < len) {
      const nextCh = text[i + 1];
      if (nextCh !== " " && nextCh !== "\t" && nextCh !== "\n" && i >= noItalicCloseBefore) {
        const italicRes = findItalicClose(text, i + 1, len, insideBold);
        if (italicRes.closeIdx === -1) {
          if (!italicRes.sawTripleOrMore) {
            noItalicCloseBefore = italicRes.lineEnd;
          }
        } else if (italicRes.closeIdx > i + 1) {
          const inner = text.slice(i + 1, italicRes.closeIdx);
          parts.push(`<em>${tokenizeInline(inner, pageLookup, insideBold, true, insideStrike, chunkGiantRuns)}</em>`);
          i = italicRes.closeIdx + 1;
          continue;
        }
      }
    }

    // Inline color span: <span data-color="..." data-bg="...">...</span>
    if (ch === "<" && text.startsWith("<span", i)) {
      const spanMatch = text
        .slice(i)
        .match(
          /^<span((?:\s+data-(?:color|bg)="(?:gray|brown|orange|yellow|green|blue|purple|pink|red)"){1,2})>/
        );
      if (spanMatch) {
        const attrs = spanMatch[1];
        const colorM = attrs.match(/data-color="([a-z]+)"/);
        const bgM = attrs.match(/data-bg="([a-z]+)"/);
        const c = colorM && isValidColorName(colorM[1]) ? colorM[1] : "";
        const bg = bgM && isValidColorName(bgM[1]) ? bgM[1] : "";
        if (c || bg) {
          const contentStart = i + spanMatch[0].length;
          const closeIdx = findMatchingSpanClose(text, contentStart);
          if (closeIdx !== -1) {
            const inner = text.slice(contentStart, closeIdx);
            const cls = `sw-inline-color${c ? ` sw-color-${c}` : ""}${bg ? ` sw-bg-${bg}` : ""}`;
            const cAttr = c ? ` data-color="${c}"` : "";
            const bgAttr = bg ? ` data-bg="${bg}"` : "";
            parts.push(`<span class="${cls}"${cAttr}${bgAttr}>${tokenizeInline(inner, pageLookup, insideBold, insideItalic, insideStrike, chunkGiantRuns)}</span>`);
            i = closeIdx + 7;
            continue;
          }
        }
      }
    }

    // Batch consecutive non-trigger characters into a single escaped slice.
    let runEnd = i + 1;
    while (runEnd < len) {
      const c = text.charCodeAt(runEnd);
      if (
        c === 10 || // \n
        c === 96 || // `
        c === 91 || // [
        c === 92 || // \
        c === 36 || // $
        c === 61 || // =
        c === 126 || // ~
        c === 42 || // *
        c === 60 // <
      ) {
        break;
      }
      runEnd += 1;
    }
    const runText = text.slice(i, runEnd);
    parts.push(
      chunkGiantRuns && runText.length > GIANT_CHUNK_CHARS
        ? chunkPlainRun(runText, true)
        : escapeHtml(runText)
    );
    i = runEnd;
  }

  return parts.join("");
}

/**
 * Converts inline Markdown to safe HTML for a contenteditable block.
 */
export function inlineMarkdownToHtml(md, pageLookup, { chunkGiantRuns = false } = {}) {
  if (!md) return "";
  const str = String(md);
  if (!/[\n[\]`\\$=~*<&>"]/.test(str)) {
    return chunkGiantRuns && str.length > GIANT_CHUNK_CHARS ? chunkPlainRun(str, false) : str;
  }
  return tokenizeInline(str, pageLookup, false, false, false, chunkGiantRuns);
}

function serializeChildNodes(
  parent,
  insideBold = false,
  insideItalic = false,
  insideStrike = false
) {
  let out = "";
  const children = Array.from(parent.childNodes);

  for (let idx = 0; idx < children.length; idx++) {
    const node = children[idx];

    if (node.nodeType === Node.TEXT_NODE) {
      out += (node.nodeValue || "").replace(/\u200B/g, "");
      continue;
    }

    if (node.nodeType !== Node.ELEMENT_NODE) {
      continue;
    }

    const tag = node.tagName.toUpperCase();

    if (node.classList.contains("page-link")) {
      const target = node.dataset.target || "";
      const label = node.dataset.label || "";
      if (target) {
        out += label ? `[[${target}|${label}]]` : `[[${target}]]`;
      }
      continue;
    }

    if (node.classList.contains("sw-inline-math")) {
      const latex = node.dataset.latex || "";
      if (latex) {
        out += `$${latex}$`;
      }
      continue;
    }

    if (node.classList.contains("sw-escaped-dollar")) {
      const txt = (node.textContent || "").replace(/\u200B/g, "");
      out += txt === "$" ? "\\$" : txt;
      continue;
    }

    if (node.classList.contains("sw-inline-color")) {
      const inner = serializeChildNodes(node, insideBold, insideItalic, insideStrike);
      if (inner.length === 0) continue;
      const c = isValidColorName(node.dataset.color) ? node.dataset.color : "";
      const bg = isValidColorName(node.dataset.bg) ? node.dataset.bg : "";
      if (!c && !bg) {
        out += inner;
      } else {
        const cAttr = c ? ` data-color="${c}"` : "";
        const bgAttr = bg ? ` data-bg="${bg}"` : "";
        out += `<span${cAttr}${bgAttr}>${inner}</span>`;
      }
      continue;
    }

    if (tag === "BR") {
      // Ignore browser-inserted trailing sentinel <br> at the end of a contenteditable element
      const isTrailingSentinel = idx === children.length - 1 && out.length > 0 && !out.endsWith("\n");
      if (isTrailingSentinel && node.getAttribute("type") === "_moz") {
        continue;
      }
      if (idx === children.length - 1 && children.length === 1 && out === "") {
        continue;
      }
      // Standard trailing BR in empty line vs intentional line break:
      if (idx === children.length - 1) {
        continue;
      }
      out += "\n";
      continue;
    }

    if (tag === "CODE") {
      const codeText = (node.textContent || "").replace(/\u200B/g, "");
      out += `\`${codeText}\``;
      continue;
    }

    if (tag === "MARK") {
      const inner = serializeChildNodes(node, insideBold, insideItalic, insideStrike);
      if (inner.length === 0) continue;
      out += `==${inner}==`;
      continue;
    }

    if (tag === "DEL" || tag === "S" || tag === "STRIKE") {
      const inner = serializeChildNodes(node, insideBold, insideItalic, true);
      if (inner.length === 0) continue;
      if (insideStrike) {
        out += inner;
      } else {
        out += `~~${inner}~~`;
      }
      continue;
    }

    if (tag === "STRONG" || tag === "B") {
      const inner = serializeChildNodes(node, true, insideItalic, insideStrike);
      if (inner.length === 0) continue;
      if (insideBold) {
        out += inner;
      } else {
        const { lead, core, trail } = splitEdgeSpaces(inner);
        out += core.length > 0 ? `${lead}**${core}**${trail}` : `${lead}${trail}`;
      }
      continue;
    }

    if (tag === "EM" || tag === "I") {
      const inner = serializeChildNodes(node, insideBold, true, insideStrike);
      if (inner.length === 0) continue;
      if (insideItalic) {
        out += inner;
      } else {
        const { lead, core, trail } = splitEdgeSpaces(inner);
        out += core.length > 0 ? `${lead}*${core}*${trail}` : `${lead}${trail}`;
      }
      continue;
    }

    if (tag === "DIV" || tag === "P") {
      const inner = serializeChildNodes(node, insideBold, insideItalic, insideStrike);
      if (out.length > 0 && !out.endsWith("\n")) {
        out += "\n";
      }
      out += inner;
      continue;
    }

    out += serializeChildNodes(node, insideBold, insideItalic, insideStrike);
  }

  return out;
}

/**
 * Serializes a contenteditable block DOM back to inline Markdown.
 */
export function domToInlineMarkdown(el) {
  return serializeChildNodes(el, false, false, false).replace(/\u200B/g, "");
}

/**
 * Detects newly closed `**bold**` or `` `code` `` right before the caret
 * and converts it into a styled DOM element in-place.
 * Returns true if a conversion occurred.
 */
export function tryAutoFormatInline(el) {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || !sel.isCollapsed) return false;

  const range = sel.getRangeAt(0);
  if (!el.contains(range.startContainer)) return false;
  if (range.startContainer.nodeType !== Node.TEXT_NODE) return false;

  const textNode = range.startContainer;
  // Do not nest inside existing inline code or page link
  if (textNode.parentElement?.closest("code, .page-link")) {
    return false;
  }

  const offset = range.startOffset;
  const full = textNode.nodeValue || "";
  if (offset < 2) return false;
  const lastCh = full.charCodeAt(offset - 1);
  // Only run formatting regexes when typing a closing marker (` * = ~).
  if (lastCh !== 96 && lastCh !== 42 && lastCh !== 61 && lastCh !== 126) {
    return false;
  }
  const before = full.slice(0, offset);
  const after = full.slice(offset);

  // Match newly closed `inline code` (skip consecutive opening backticks such as `` or ```)
  const codeMatch = before.match(/`([^`\n]+)`$/);
  if (codeMatch) {
    const inside = codeMatch[1];
    const startIdx = before.length - codeMatch[0].length;
    const prevChar = startIdx > 0 ? before[startIdx - 1] : "";
    if (prevChar !== "`") {
      const prefix = before.slice(0, startIdx);

      const codeEl = document.createElement("code");
      codeEl.className = "inline-code";
      codeEl.spellcheck = false;
      codeEl.setAttribute("spellcheck", "false");
      codeEl.textContent = inside;

      const parent = textNode.parentNode;
      if (prefix) {
        parent.insertBefore(document.createTextNode(prefix), textNode);
      }
      parent.insertBefore(codeEl, textNode);
      const trailing = document.createTextNode(after.length > 0 ? after : "\u200B");
      parent.insertBefore(trailing, textNode);
      parent.removeChild(textNode);

      const nextRange = document.createRange();
      nextRange.setStart(trailing, after.length > 0 ? 0 : 1);
      nextRange.collapse(true);
      sel.removeAllRanges();
      sel.addRange(nextRange);
      return true;
    }
  }

  // Match newly closed **bold** (skip if already inside <strong>)
  if (!textNode.parentElement?.closest("strong, b")) {
    const boldMatch = before.match(/\*\*([^*\n]+)\*\*$/);
    if (boldMatch) {
      const inside = boldMatch[1];
      const startIdx = before.length - boldMatch[0].length;
      const prefix = before.slice(0, startIdx);

      const strongEl = document.createElement("strong");
      strongEl.textContent = inside;

      const parent = textNode.parentNode;
      if (prefix) {
        parent.insertBefore(document.createTextNode(prefix), textNode);
      }
      parent.insertBefore(strongEl, textNode);
      const trailing = document.createTextNode(after.length > 0 ? after : "\u200B");
      parent.insertBefore(trailing, textNode);
      parent.removeChild(textNode);

      const nextRange = document.createRange();
      nextRange.setStart(trailing, after.length > 0 ? 0 : 1);
      nextRange.collapse(true);
      sel.removeAllRanges();
      sel.addRange(nextRange);
      return true;
    }
  }

  // Match newly closed ==highlight== (skip if already inside <mark>)
  if (!textNode.parentElement?.closest("mark")) {
    const hlMatch = before.match(/==([^=\n]+)==$/);
    if (hlMatch) {
      const inside = hlMatch[1];
      const startIdx = before.length - hlMatch[0].length;
      const prefix = before.slice(0, startIdx);

      const markEl = document.createElement("mark");
      markEl.className = "inline-highlight";
      markEl.textContent = inside;

      const parent = textNode.parentNode;
      if (prefix) {
        parent.insertBefore(document.createTextNode(prefix), textNode);
      }
      parent.insertBefore(markEl, textNode);
      const trailing = document.createTextNode(after.length > 0 ? after : "\u200B");
      parent.insertBefore(trailing, textNode);
      parent.removeChild(textNode);

      const nextRange = document.createRange();
      nextRange.setStart(trailing, after.length > 0 ? 0 : 1);
      nextRange.collapse(true);
      sel.removeAllRanges();
      sel.addRange(nextRange);
      return true;
    }
  }

  // Match newly closed ~~strikethrough~~ (skip if already inside <del>)
  if (!textNode.parentElement?.closest("del, s, strike")) {
    const delMatch = before.match(/~~([^~\n]+)~~$/);
    if (delMatch) {
      const inside = delMatch[1];
      const startIdx = before.length - delMatch[0].length;
      const prefix = before.slice(0, startIdx);

      const delEl = document.createElement("del");
      delEl.textContent = inside;

      const parent = textNode.parentNode;
      if (prefix) {
        parent.insertBefore(document.createTextNode(prefix), textNode);
      }
      parent.insertBefore(delEl, textNode);
      const trailing = document.createTextNode(after.length > 0 ? after : "\u200B");
      parent.insertBefore(trailing, textNode);
      parent.removeChild(textNode);

      const nextRange = document.createRange();
      nextRange.setStart(trailing, after.length > 0 ? 0 : 1);
      nextRange.collapse(true);
      sel.removeAllRanges();
      sel.addRange(nextRange);
      return true;
    }
  }

  // Match newly closed *italic* (skip if already inside <em> or **)
  if (!textNode.parentElement?.closest("em, i")) {
    const emMatch = before.match(/(^|[^*])\*([^*\s\n](?:[^*\n]*[^*\s\n])?)\*$/);
    if (emMatch) {
      const inside = emMatch[2];
      const lead = emMatch[1] || "";
      const startIdx = before.length - emMatch[0].length + lead.length;
      const prefix = before.slice(0, startIdx);

      const emEl = document.createElement("em");
      emEl.textContent = inside;

      const parent = textNode.parentNode;
      if (prefix) {
        parent.insertBefore(document.createTextNode(prefix), textNode);
      }
      parent.insertBefore(emEl, textNode);
      const trailing = document.createTextNode(after.length > 0 ? after : "\u200B");
      parent.insertBefore(trailing, textNode);
      parent.removeChild(textNode);

      const nextRange = document.createRange();
      nextRange.setStart(trailing, after.length > 0 ? 0 : 1);
      nextRange.collapse(true);
      sel.removeAllRanges();
      sel.addRange(nextRange);
      return true;
    }
  }

  return false;
}
