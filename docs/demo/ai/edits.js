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

import { displayNameForLink, escapeHtml } from "../inline.js";
import { findInlineMathEnd } from "../math.js";
import { isMermaidLanguage } from "../mermaid.js";
import { streamRecovery, ungroundedTargets } from "./recovery.js";

export const EDIT_FENCE_REGEX_SOURCE = "```skillweaver-edits[^\\n]*\\r?\\n([\\s\\S]*?)\\r?\\n[ \\t]*```[ \\t]*(?=\\r?\\n|$)";
export const SKILL_FENCE_REGEX_SOURCE = "```skillweaver-skill[^\\n]*\\r?\\n([\\s\\S]*?)```";

export const PAGE_ICON_SVG = `<svg class="ai-page-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 2h5.5L13 5.5V14H4z"/><path d="M9.5 2v3.5H13"/><path d="M6.2 8.2h4.2M6.2 10.7h3.2"/></svg>`;

export const PAGE_LINK_ICON_SVG = `<svg class="ai-link-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 2h5.5L12 5.5V8.5M3 2v11.5h4.2"/><path d="M8.5 2v3.5H12"/><path d="M5 7.5h3.2M5 10h2"/><path d="M9.5 14l4-4M10.5 10h3v3"/></svg>`;

export const SKILL_ICON_SVG = `<svg class="ai-skill-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 2l1.35 3.65L13 7l-3.65 1.35L8 12l-1.35-3.65L3 7l3.65-1.35z"/><path d="M12.6 10.6l.55 1.45 1.45.55-1.45.55-.55 1.45-.55-1.45-1.45-.55 1.45-.55z"/></svg>`;

function extractFencesWithRegex(text, regexSource) {
  const src = String(text || "");
  const regex = new RegExp(regexSource, "g");
  const fences = [];
  let match;
  while ((match = regex.exec(src)) !== null) {
    fences.push({
      start: match.index,
      end: regex.lastIndex,
      rawJson: match[1].trim(),
    });
  }
  return fences;
}

function hasEditOpMarkers(raw) {
  const s = String(raw || "");
  const hasActionKey = /"(?:op|action)"\s*:/i.test(s);
  const hasTargetKey = /"(?:block_id|blockId|blocks|block)"\s*:/i.test(s);
  return hasActionKey && hasTargetKey;
}

function findCodeFenceRanges(text) {
  const src = String(text || "");
  const regex = /```[^\n]*\r?\n[\s\S]*?```/g;
  const ranges = [];
  let match;
  while ((match = regex.exec(src)) !== null) {
    ranges.push({ start: match.index, end: regex.lastIndex });
  }
  return ranges;
}

function rangesOverlap(a, b) {
  return a.start < b.end && b.start < a.end;
}

function extractBareEditJsonArrays(text, occupiedRanges) {
  const src = String(text || "");
  const found = [];
  const lineStartRe = /(?:^|\r?\n)([ \t]*\[)/g;
  let match;
  while ((match = lineStartRe.exec(src)) !== null) {
    const bracketStart = match.index + match[0].length - 1;
    if (occupiedRanges.some((r) => bracketStart >= r.start && bracketStart < r.end)) {
      continue;
    }
    let depth = 0;
    let inStr = false;
    let escaped = false;
    let endIdx = -1;
    for (let i = bracketStart; i < src.length; i++) {
      const ch = src[i];
      if (inStr) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inStr = false;
        }
        continue;
      }
      if (ch === '"') {
        inStr = true;
      } else if (ch === "[") {
        depth += 1;
      } else if (ch === "]") {
        depth -= 1;
        if (depth === 0) {
          endIdx = i + 1;
          break;
        }
      }
    }
    if (endIdx === -1) continue;
    const rawJson = src.slice(bracketStart, endIdx).trim();
    if (hasEditOpMarkers(rawJson) && parseEditOps(rawJson)) {
      const span = { start: bracketStart, end: endIdx, rawJson };
      if (!occupiedRanges.some((r) => rangesOverlap(span, r))) {
        found.push(span);
        occupiedRanges.push(span);
      }
    }
  }
  return found;
}

export function extractEditFences(text) {
  const src = String(text || "");
  const explicit = extractFencesWithRegex(src, EDIT_FENCE_REGEX_SOURCE);
  const skillFences = extractFencesWithRegex(src, SKILL_FENCE_REGEX_SOURCE);
  const occupied = [...explicit, ...skillFences];

  const jsonOrUntaggedRegex = /```(?:json)?[ \t]*\r?\n([\s\S]*?)```/gi;
  let match;
  while ((match = jsonOrUntaggedRegex.exec(src)) !== null) {
    const span = {
      start: match.index,
      end: jsonOrUntaggedRegex.lastIndex,
      rawJson: match[1].trim(),
    };
    if (occupied.some((r) => rangesOverlap(span, r))) continue;
    if (hasEditOpMarkers(span.rawJson) && parseEditOps(span.rawJson)) {
      explicit.push(span);
      occupied.push(span);
    }
  }

  const allCodeFences = findCodeFenceRanges(src);
  const bareArrays = extractBareEditJsonArrays(src, [...occupied, ...allCodeFences]);
  explicit.push(...bareArrays);

  explicit.sort((a, b) => a.start - b.start);
  return explicit;
}

export function extractSkillFences(text) {
  return extractFencesWithRegex(text, SKILL_FENCE_REGEX_SOURCE);
}

export function stripEditFences(text) {
  const src = String(text || "");
  const spans = [...extractEditFences(src), ...extractSkillFences(src)].sort(
    (a, b) => a.start - b.start
  );
  if (!spans.length) return src.trim();
  let out = "";
  let cursor = 0;
  for (const span of spans) {
    if (span.start < cursor) continue;
    out += src.slice(cursor, span.start);
    cursor = span.end;
  }
  out += src.slice(cursor);
  return out.replace(/\n{3,}/g, "\n\n").trim();
}

export const stripProposalFences = stripEditFences;

export function isTruncatedFinishReason(reason, hasVisibleText = false) {
  return streamRecovery(reason, hasVisibleText === true).showBanner;
}

function isWebToolName(name) {
  return name === "web_search" || name === "fetch_url";
}

function renderToolIconSvg(name) {
  if (name === "web_search") {
    return '<svg class="ai-tool-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" aria-hidden="true"><circle cx="8" cy="8" r="5.5"/><path d="M2.8 8h10.4M8 2.5a7.5 7.5 0 0 1 0 11M8 2.5a7.5 7.5 0 0 0 0 11"/></svg>';
  }
  if (name === "fetch_url") {
    return '<svg class="ai-tool-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6.8 9.2a3.2 3.2 0 0 0 4.5 0l1.9-1.9a3.2 3.2 0 0 0-4.5-4.5L7.6 3.9"/><path d="M9.2 6.8a3.2 3.2 0 0 0-4.5 0L2.8 8.7a3.2 3.2 0 0 0 4.5 4.5l1.1-1.1"/></svg>';
  }
  return "";
}

export function renderToolCallsHtml(msg, isStreamingThisMsg = false) {
  const calls = Array.isArray(msg?.toolCalls) ? msg.toolCalls : [];
  if (!calls.length) return "";

  const runningCalls = calls.filter((c) => c.status === "running");
  const totalMs = calls.reduce((sum, c) => sum + (Number(c.durationMs) || 0), 0);
  const errorCount = calls.filter((c) => c.status === "error").length;
  const webCount = calls.filter((c) => isWebToolName(c.name)).length;
  const vaultCount = calls.length - webCount;

  let summaryText;
  if (isStreamingThisMsg && runningCalls.length > 0) {
    const activeName = runningCalls[runningCalls.length - 1].name;
    summaryText = `Running ${activeName}...`;
  } else {
    const toolGroupLabel =
      webCount > 0 && vaultCount > 0
        ? "Vault & Web Tools"
        : webCount > 0
          ? "Web Search"
          : "Vault Tools";
    const countLabel = `${calls.length} call${calls.length === 1 ? "" : "s"}`;
    const timePart = totalMs > 0 ? ` · ${totalMs} ms` : "";
    const errPart = errorCount > 0 ? ` · ${errorCount} failed` : "";
    summaryText = `${toolGroupLabel} (${countLabel}${timePart}${errPart})`;
  }

  const expandedMap = msg?._expandedTools || {};
  const pillsHtml = calls
    .map((c, idx) => {
      const statusKind =
        c.status === "running"
          ? "running"
          : c.toolStatus === "error" || c.status === "error"
            ? "error"
            : c.toolStatus === "empty"
              ? "empty"
              : c.toolStatus === "partial"
                ? "partial"
                : "done";
      const statusCls = `is-${statusKind}`;
      const webCls = isWebToolName(c.name) ? " is-web-tool" : "";
      const isExpanded = Boolean(expandedMap[idx]);
      const argsHtml = c.args
        ? `<span class="ai-tool-args">(${escapeHtml(c.args)})</span>`
        : "";
      let metaHtml = "";
      const msPart =
        c.durationMs !== undefined && c.durationMs !== null ? ` &middot; ${Number(c.durationMs)} ms` : "";
      if (statusKind === "running") {
        metaHtml = `<span class="ai-tool-ms">...</span>`;
      } else if (statusKind === "error") {
        metaHtml = `<span class="ai-tool-ms">error</span>`;
      } else if (statusKind === "empty") {
        const emptyTag =
          c.name === "find_graph_paths"
            ? "no path"
            : c.name === "graph_neighborhood"
              ? "0 neighbors"
              : c.name === "search_vault"
                ? "no matches"
                : c.name === "web_search"
                  ? "no web results"
                  : "empty";
        metaHtml = `<span class="ai-tool-ms">&middot; ${emptyTag}${msPart}</span>`;
      } else if (statusKind === "partial") {
        const previewStr = String(c.outputPreview || "");
        const partialTag = previewStr.includes('"truncated": true') || previewStr.includes('"truncated":true')
          ? "truncated"
          : "partial";
        metaHtml = `<span class="ai-tool-ms">&middot; ${partialTag}${msPart}</span>`;
      } else if (c.durationMs !== undefined && c.durationMs !== null) {
        metaHtml = `<span class="ai-tool-ms">&middot; ${Number(c.durationMs)} ms</span>`;
      }
      const titleParts = [c.name];
      if (c.args) titleParts.push(`(${c.args})`);
      if (statusKind === "empty" || statusKind === "partial") titleParts.push(`[${statusKind}]`);
      if (c.error) titleParts.push(`- ${c.error}`);
      titleParts.push("(Click to inspect output)");
      const titleAttr = ` title="${escapeHtml(titleParts.join(" "))}"`;
      const iconHtml = renderToolIconSvg(c.name);
      return `<button type="button" class="ai-tool-pill ${statusCls}${webCls}${isExpanded ? " is-selected" : ""}" data-tool-inspect="${escapeHtml(msg.id || "")}" data-tool-idx="${idx}" aria-expanded="${isExpanded ? "true" : "false"}"${titleAttr}>${iconHtml || '<span class="ai-tool-dot" aria-hidden="true"></span>'}<span class="ai-tool-name">${escapeHtml(c.name)}</span>${argsHtml}${metaHtml}</button>`;
    })
    .join("");

  const inspectorsHtml = calls
    .map((c, idx) => {
      if (!expandedMap[idx]) return "";
      const timing =
        c.status === "running"
          ? "running..."
          : c.status === "error"
            ? "error"
            : c.durationMs !== undefined && c.durationMs !== null
              ? `${Number(c.durationMs)} ms`
              : "done";
      const argsLine = c.args
        ? `<div class="ai-tool-inspector-args">args: <code>${escapeHtml(c.args)}</code></div>`
        : "";
      const previewBody = c.outputPreview
        ? c.outputPreview
        : c.error
          ? c.error
          : c.status === "running"
            ? "Running tool..."
            : "No output preview recorded.";
      return `
        <div class="ai-tool-inspector">
          <div class="ai-tool-inspector-head">
            <span class="ai-tool-inspector-title"><code>${escapeHtml(c.name)}</code> &middot; ${escapeHtml(timing)}</span>
            <button type="button" class="ai-tool-inspector-close" data-tool-close="${escapeHtml(msg.id || "")}" data-tool-idx="${idx}" title="Hide output">&times;</button>
          </div>
          ${argsLine}
          <pre class="ai-tool-preview-pre"><code>${escapeHtml(previewBody)}</code></pre>
        </div>
      `;
    })
    .join("");

  const openAttr = msg?._toolsCollapsed ? "" : " open";
  return `
    <details class="ai-tools-trace" data-tools-msg="${escapeHtml(msg.id || "")}"${openAttr}>
      <summary class="ai-tools-summary">
        <span class="ai-tools-summary-label">${escapeHtml(summaryText)}</span>
      </summary>
      <div class="ai-tools-list">${pillsHtml}</div>
      ${inspectorsHtml}
    </details>
  `;
}

export function tryParseJsonWithRepair(raw) {
  let candidate = String(raw || "").trim();
  if (!candidate) return null;
  if (candidate.startsWith("```")) {
    candidate = candidate
      .replace(/^```[a-zA-Z0-9_-]*\r?\n?/, "")
      .replace(/\r?\n?```$/, "")
      .trim();
  }
  try {
    return JSON.parse(candidate);
  } catch {
    const firstBracket = candidate.indexOf("[");
    const firstBrace = candidate.indexOf("{");
    let startIdx = -1;
    let endIdx = -1;
    if (firstBracket !== -1 && (firstBrace === -1 || firstBracket < firstBrace)) {
      startIdx = firstBracket;
      endIdx = candidate.lastIndexOf("]");
    } else if (firstBrace !== -1) {
      startIdx = firstBrace;
      endIdx = candidate.lastIndexOf("}");
    }
    if (startIdx === -1 || endIdx <= startIdx) return null;
    const sliced = candidate.slice(startIdx, endIdx + 1).replace(/,\s*([}\]])/g, "$1");
    try {
      return JSON.parse(sliced);
    } catch {
      return null;
    }
  }
}

const EDIT_OP_ALIASES = {
  replace: "replace",
  update: "replace",
  modify: "replace",
  edit: "replace",
  insert_after: "insert_after",
  insert: "insert_after",
  add_after: "insert_after",
  insert_before: "insert_before",
  add_before: "insert_before",
  append: "append",
  add: "append",
  delete: "delete",
  remove: "delete",
};

function stripBlockIdBrackets(raw) {
  let s = String(raw ?? "").trim();
  if (s.startsWith("[") && s.endsWith("]")) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

function synthesizeEditBlock(op, canonicalOp) {
  if (op.block && typeof op.block === "object" && !Array.isArray(op.block)) {
    return { block: op.block, preserveTargetType: false };
  }
  const hasPayload =
    typeof op.content === "string" ||
    typeof op.text === "string" ||
    typeof op.markdown === "string" ||
    typeof op.raw === "string" ||
    Array.isArray(op.rows);
  if (!hasPayload) {
    return { block: null, preserveTargetType: false };
  }
  const explicitType =
    typeof op.block_type === "string" && op.block_type.trim()
      ? op.block_type.trim()
      : typeof op.type === "string" &&
          op.type.trim() &&
          !EDIT_OP_ALIASES[op.type.trim().toLowerCase()]
        ? op.type.trim()
        : null;
  const block = {
    type: explicitType || "paragraph",
  };
  if (typeof op.raw === "string") {
    block.raw = op.raw;
  } else {
    block.content =
      typeof op.content === "string"
        ? op.content
        : typeof op.text === "string"
          ? op.text
          : typeof op.markdown === "string"
            ? op.markdown
            : "";
  }
  for (const key of [
    "level",
    "checked",
    "language",
    "alignments",
    "col_widths",
    "rows",
    "src",
    "alt",
    "color",
    "bg",
    "indent",
    "outdent",
    "start",
  ]) {
    if (op[key] !== undefined) block[key] = op[key];
  }
  return {
    block,
    preserveTargetType: canonicalOp === "replace" && !explicitType,
  };
}

export function parseEditOps(rawJson) {
  const parsed = tryParseJsonWithRepair(rawJson);
  if (!parsed) return null;
  const rawOps = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.edits)
      ? parsed.edits
      : Array.isArray(parsed?.operations)
        ? parsed.operations
        : null;
  if (!Array.isArray(rawOps) || !rawOps.length) return null;

  const normalized = [];
  for (const op of rawOps) {
    if (!op || typeof op !== "object") continue;
    const rawOpName =
      typeof op.op === "string"
        ? op.op
        : typeof op.action === "string"
          ? op.action
          : typeof op.type === "string" && EDIT_OP_ALIASES[op.type.trim().toLowerCase()]
            ? op.type
            : "";
    const canonicalOp = EDIT_OP_ALIASES[rawOpName.trim().toLowerCase()];
    if (!canonicalOp) {
      if (rawOpName.trim()) {
        normalized.push({ ...op, op: rawOpName.trim(), _unknown: true });
      }
      continue;
    }

    const rawBlockId = op.block_id ?? op.blockId ?? op.id;
    const blockId = stripBlockIdBrackets(typeof rawBlockId === "string" ? rawBlockId : "");
    const originalText =
      typeof op.original_text === "string"
        ? op.original_text
        : typeof op.expected_text === "string"
          ? op.expected_text
          : undefined;
    const origField = originalText !== undefined ? { original_text: originalText } : {};

    if (canonicalOp === "replace") {
      if (Array.isArray(op.blocks) && op.blocks.length > 0 && blockId.length > 0) {
        normalized.push({
          ...op,
          op: "replace",
          block_id: blockId,
          blocks: op.blocks,
          ...origField,
        });
      } else {
        const { block, preserveTargetType } = synthesizeEditBlock(op, canonicalOp);
        if (blockId.length > 0 && block) {
          normalized.push({
            ...op,
            op: "replace",
            block_id: blockId,
            block,
            ...origField,
            ...(preserveTargetType ? { _preserveTargetType: true } : {}),
          });
        }
      }
    } else if (canonicalOp === "insert_after" || canonicalOp === "insert_before") {
      const synth = !Array.isArray(op.blocks) ? synthesizeEditBlock(op, canonicalOp).block : null;
      const blocks = Array.isArray(op.blocks) ? op.blocks : synth ? [synth] : null;
      if (blockId.length > 0 && blocks && blocks.length > 0) {
        normalized.push({ ...op, op: canonicalOp, block_id: blockId, blocks, ...origField });
      }
    } else if (canonicalOp === "append") {
      const synth = !Array.isArray(op.blocks) ? synthesizeEditBlock(op, canonicalOp).block : null;
      const blocks = Array.isArray(op.blocks) ? op.blocks : synth ? [synth] : null;
      if (blocks && blocks.length > 0) {
        normalized.push({ ...op, op: "append", blocks });
      }
    } else if (canonicalOp === "delete") {
      if (blockId.length > 0) {
        normalized.push({ ...op, op: "delete", block_id: blockId, ...origField });
      }
    }
  }
  return normalized.length ? normalized : null;
}

export function normalizeSkillSlug(raw) {
  return String(raw || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/, "");
}

export function parseSkillProposal(rawJson) {
  const parsed = tryParseJsonWithRepair(rawJson);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;

  const body =
    typeof parsed.body === "string"
      ? parsed.body.trim()
      : typeof parsed.instructions === "string"
        ? parsed.instructions.trim()
        : "";
  const rawSlug = typeof parsed.slug === "string" ? parsed.slug.trim() : "";
  const rawName = typeof parsed.name === "string" ? parsed.name.trim() : "";
  if (!body || (!rawSlug && !rawName)) return null;

  const slug = normalizeSkillSlug(rawSlug || rawName);
  if (!slug) return null;

  const scope = String(parsed.scope || "vault").trim().toLowerCase() === "global" ? "global" : "vault";
  const description = typeof parsed.description === "string" ? parsed.description.trim() : "";
  return {
    slug,
    name: rawName || slug,
    description,
    scope,
    body,
  };
}

export function summarizeBlockPayload(block) {
  if (!block) return "";
  if (block.type === "frontmatter") return "--- (YAML Frontmatter)";
  if (block.type === "raw_markdown") return block.raw || "";
  if (block.type === "heading") return `${"#".repeat(block.level || 1)} ${block.content || ""}`;
  if (block.type === "bullet_list") return `• ${block.content || ""}`;
  if (block.type === "numbered_list") return `1. ${block.content || ""}`;
  if (block.type === "todo") return `[${block.checked ? "x" : " "}] ${block.content || ""}`;
  if (block.type === "quote") return `> ${block.content || ""}`;
  if (block.type === "divider") return "--- (Divider)";
  if (block.type === "code") return `\`\`\`${block.language || ""}\n${block.content || ""}\n\`\`\``;
  if (block.type === "math") return `$$ ${block.content || ""} $$`;
  if (block.type === "table") {
    const rows = Array.isArray(block.rows)
      ? block.rows
      : Array.isArray(block.headers)
        ? [block.headers]
        : [];
    const colCount = rows[0]?.length || block.alignments?.length || 0;
    const headerPreview = (rows[0] || []).slice(0, 3).join(" | ");
    return `Table (${rows.length}×${colCount})${headerPreview ? `: ${headerPreview}` : ""}`;
  }
  return block.content || "";
}

export function compactAssistantHistoryContent(msg) {
  const text = String(msg?.content || "");
  const allFences = [
    ...extractEditFences(text).map((f, idx) => ({ ...f, kind: "edit", idx })),
    ...extractSkillFences(text).map((f, idx) => ({ ...f, kind: "skill", idx })),
  ].sort((a, b) => a.start - b.start);
  if (!allFences.length) return text;

  let out = "";
  let lastIdx = 0;
  for (const f of allFences) {
    out += text.slice(lastIdx, f.start);
    if (f.kind === "edit") {
      const ops = parseEditOps(f.rawJson);
      const count = ops ? ops.length : 0;
      const countLabel = count > 0 ? `${count} page edit${count === 1 ? "" : "s"}` : "page edits";
      const status = msg?.proposalStates?.[f.idx] || "pending";
      const statusLabel =
        status === "accepted"
          ? "Accepted by user"
          : status === "rejected"
            ? "Rejected by user"
            : "Pending review";
      out += `[Proposed ${countLabel}: ${statusLabel}]`;
    } else {
      const proposal = parseSkillProposal(f.rawJson);
      const label = proposal ? `@${proposal.slug}` : "skill";
      const status = msg?.proposalStates?.[`skill-${f.idx}`] || "pending";
      const statusLabel =
        status === "accepted"
          ? "Saved by user"
          : status === "accepted-pinned"
            ? "Saved & pinned by user"
            : status === "rejected"
              ? "Rejected by user"
              : "Pending review";
      out += `[Proposed skill ${label}: ${statusLabel}]`;
    }
    lastIdx = f.end;
  }
  out += text.slice(lastIdx);
  return out.trim();
}

function normalizeCitationTarget(raw) {
  let target = String(raw || "").trim();
  const pipe = target.indexOf("|");
  if (pipe >= 0) target = target.slice(0, pipe).trim();
  const hash = target.indexOf("#");
  if (hash >= 0) target = target.slice(0, hash).trim();
  target = target.replace(/\\/g, "/");
  if (target.startsWith("./")) target = target.slice(2);
  return target.toLowerCase();
}

function formatAiCitationLabel(target, label = "") {
  const trimmed = String(label || "").trim();
  if (trimmed) {
    if (trimmed.includes("/") || trimmed.includes("\\") || /\.md$/i.test(trimmed)) {
      const normalized = trimmed.replace(/\\/g, "/");
      const base = (normalized.split("/").pop() || normalized).replace(/\.md$/i, "");
      if (base) return base;
    }
    return trimmed;
  }
  return displayNameForLink(target, "");
}

function renderInlineLinkButtonHtml(target, label = "", ungroundedSet = null) {
  const display = escapeHtml(formatAiCitationLabel(target, label));
  const escTarget = escapeHtml(target);
  const isUngrounded =
    Boolean(ungroundedSet && ungroundedSet.size > 0 && ungroundedSet.has(normalizeCitationTarget(target)));
  const cls = isUngrounded
    ? "ai-ref-link ai-inline-link-btn is-ungrounded"
    : "ai-ref-link ai-inline-link-btn";
  const titleAttr = isUngrounded
    ? ` title="Not in tool results (${escTarget})"`
    : ` title="${escTarget}"`;
  return `<button class="${cls}" data-target="${escTarget}" type="button"${titleAttr}>${PAGE_LINK_ICON_SVG}<span class="ai-inline-link-label">${display}</span></button>`;
}

function renderInlineSkillButtonHtml(slug) {
  const cleanSlug = String(slug || "").toLowerCase();
  const escSlug = escapeHtml(cleanSlug);
  return `<button class="ai-inline-skill-btn" data-skill-slug="${escSlug}" type="button" title="Open skill @${escSlug}">${SKILL_ICON_SVG}<span class="ai-inline-skill-label">@${escapeHtml(slug)}</span></button>`;
}

function renderPlainUserSegment(seg, knownSkillSlugs) {
  if (!seg) return "";
  if (!knownSkillSlugs || knownSkillSlugs.size === 0) {
    return escapeHtml(seg).replace(/\n/g, "<br>");
  }

  const skillRegex = /(^|[\s(\[])@([a-zA-Z0-9][a-zA-Z0-9_-]{0,63})(?=$|[\s.,!?;:)\]])/g;
  let out = "";
  let lastIdx = 0;
  let match;
  while ((match = skillRegex.exec(seg)) !== null) {
    const lead = match[1] || "";
    const rawSlug = match[2];
    const tokenStart = match.index + lead.length;
    if (knownSkillSlugs.has(rawSlug.toLowerCase())) {
      if (tokenStart > lastIdx) {
        out += escapeHtml(seg.slice(lastIdx, tokenStart)).replace(/\n/g, "<br>");
      }
      out += renderInlineSkillButtonHtml(rawSlug);
      lastIdx = skillRegex.lastIndex;
    }
  }
  if (lastIdx < seg.length) {
    out += escapeHtml(seg.slice(lastIdx)).replace(/\n/g, "<br>");
  }
  return out;
}

export function renderUserMessageHtml(text, knownSkillSlugs = null) {
  const src = String(text || "");
  const regex = /\[\[([^\]|\n]+)(?:\|([^\]\n]+))?\]\]/g;
  let out = "";
  let lastIdx = 0;
  let match;
  while ((match = regex.exec(src)) !== null) {
    if (match.index > lastIdx) {
      out += renderPlainUserSegment(src.slice(lastIdx, match.index), knownSkillSlugs);
    }
    const target = match[1].trim();
    const label = (match[2] || "").trim();
    if (target) {
      out += renderInlineLinkButtonHtml(target, label);
    } else {
      out += renderPlainUserSegment(match[0], knownSkillSlugs);
    }
    lastIdx = regex.lastIndex;
  }
  if (lastIdx < src.length) {
    out += renderPlainUserSegment(src.slice(lastIdx), knownSkillSlugs);
  }
  return out;
}

function applyInlineDecorations(escaped) {
  return escaped
    .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
    .replace(/__([^_\n]+)__/g, "<strong>$1</strong>")
    .replace(/(^|[^*])\*([^*\s\n](?:[^*\n]*[^*\s\n])?)\*(?!\*)/g, "$1<em>$2</em>")
    .replace(/(^|[^\w])_([^_\s\n](?:[^_\n]*[^_\s\n])?)_(?!\w)/g, "$1<em>$2</em>")
    .replace(/~~([^~\n]+)~~/g, '<del class="ai-md-del">$1</del>')
    .replace(/==([^=\n]+)==/g, '<mark class="ai-md-mark">$1</mark>');
}

function renderAiInlineMathHtml(latex) {
  const esc = escapeHtml(latex);
  return `<span class="sw-inline-math" data-latex="${esc}"><span class="sw-inline-math-render">${esc}</span></span>`;
}

function renderAiDisplayMathBlockHtml(latex) {
  const clean = String(latex || "").trim();
  const esc = escapeHtml(clean);
  return `<div class="sw-ai-math-block" data-latex="${esc}" data-display="1"><div class="sw-math-render">${esc}</div><button type="button" class="sw-math-copy-btn" data-copy-latex="${esc}" title="Copy LaTeX">Copy LaTeX</button></div>`;
}

function extractInlineMathTokens(str, pushToken) {
  let out = "";
  let i = 0;
  while (i < str.length) {
    if (str[i] === "\uE000") {
      const endTok = str.indexOf("\uE001", i + 1);
      if (endTok !== -1) {
        out += str.slice(i, endTok + 1);
        i = endTok + 1;
        continue;
      }
    }
    if (str[i] === "\\" && str[i + 1] === "(") {
      const closeIdx = str.indexOf("\\)", i + 2);
      if (closeIdx > i + 2) {
        const inner = str.slice(i + 2, closeIdx);
        if (!inner.includes("\n") && inner.trim().length > 0) {
          out += pushToken(renderAiInlineMathHtml(inner.trim()));
          i = closeIdx + 2;
          continue;
        }
      }
    }
    if (str[i] === "\\" && str[i + 1] === "$") {
      out += pushToken("$");
      i += 2;
      continue;
    }
    if (str[i] === "$") {
      if (str[i + 1] === "$") {
        out += "$$";
        i += 2;
        continue;
      }
      const closeIdx = findInlineMathEnd(str, i);
      if (closeIdx !== -1) {
        const latex = str.slice(i + 1, closeIdx);
        out += pushToken(renderAiInlineMathHtml(latex));
        i = closeIdx + 1;
        continue;
      }
    }
    out += str[i];
    i += 1;
  }
  return out;
}

export function renderInlineFormattedText(text, ungroundedSet = null) {
  const tokens = [];
  const pushToken = (html) => {
    const idx = tokens.length;
    tokens.push(html);
    return `\uE000SWTOK${idx}\uE001`;
  };

  // Extract inline code first so wikilinks, links, math, and asterisks inside code stay literal.
  let staged = String(text || "").replace(/`([^`\n]+)`/g, (_, code) =>
    pushToken(`<code class="inline-code">${escapeHtml(code)}</code>`)
  );

  // Extract [[wikilinks]] before HTML escaping.
  staged = staged.replace(/\[\[([^\]|\n]+)(?:\|([^\]\n]+))?\]\]/g, (full, rawTarget, rawLabel) => {
    const target = rawTarget.trim();
    const label = (rawLabel || "").trim();
    if (!target) return full;
    return pushToken(renderInlineLinkButtonHtml(target, label, ungroundedSet));
  });

  // Extract safe http(s) Markdown links [label](url).
  staged = staged.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)<>"]+)\)/gi, (_, rawLabel, rawUrl) => {
    const safeUrl = escapeHtml(rawUrl.trim());
    const labelHtml = applyInlineDecorations(escapeHtml(rawLabel)).replace(
      /\uE000SWTOK(\d+)\uE001/g,
      (__, i) => tokens[Number(i)] || ""
    );
    return pushToken(
      `<a class="ai-md-link" href="${safeUrl}" data-external-url="${safeUrl}" rel="noopener noreferrer">${labelHtml}</a>`
    );
  });

  // Extract \(...\) and currency-safe $...$ inline math outside code & links.
  staged = extractInlineMathTokens(staged, pushToken);

  if (ungroundedSet && ungroundedSet.size > 0) {
    staged = staged.replace(/(^|[\s"'`(])((?:[\w.-]+\/)*[\w.-]+\.md)\b/gi, (full, lead, mdPath) => {
      if (!ungroundedSet.has(normalizeCitationTarget(mdPath))) return full;
      return `${lead}${pushToken(
        `<span class="ai-md-ungrounded-ref" title="Not in tool results">${escapeHtml(mdPath)}</span>`
      )}`;
    });
  }

  const formatted = applyInlineDecorations(escapeHtml(staged)).replace(/\n/g, "<br>");
  return formatted.replace(/\uE000SWTOK(\d+)\uE001/g, (_, i) => tokens[Number(i)] || "");
}

function isHorizontalRuleLine(line) {
  return /^\s{0,3}(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/.test(line);
}

function parseAtxHeading(line) {
  const m = line.match(/^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/);
  if (!m) return null;
  return { level: m[1].length, text: m[2] };
}

function splitTableRow(line) {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|")) trimmed = trimmed.slice(0, -1);
  return trimmed.split("|").map((cell) => cell.trim());
}

function parseTableAlignRow(line) {
  if (!line || !line.includes("-")) return null;
  const cells = splitTableRow(line);
  if (cells.length === 0) return null;
  const aligns = [];
  for (const cell of cells) {
    if (!/^:?-{2,}:?$/.test(cell)) return null;
    if (cell.startsWith(":") && cell.endsWith(":")) {
      aligns.push("center");
    } else if (cell.endsWith(":")) {
      aligns.push("right");
    } else {
      aligns.push("left");
    }
  }
  return aligns;
}

function parseListLine(line) {
  const m = line.match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/);
  if (!m) return null;
  const indent = m[1].replace(/\t/g, "  ").length;
  const ordered = /^\d/.test(m[2]);
  return { indent, ordered, text: m[3] };
}

function renderListBlock(items, ungroundedSet = null) {
  if (!items.length) return "";
  const buildLevel = (startIdx, baseIndent, isOrdered) => {
    const tag = isOrdered ? "ol" : "ul";
    const out = [`<${tag} class="ai-md-list">`];
    let i = startIdx;
    while (i < items.length) {
      const item = items[i];
      if (item.indent < baseIndent) break;
      if (item.indent === baseIndent && item.ordered !== isOrdered) break;
      if (item.indent > baseIndent) {
        const sub = buildLevel(i, item.indent, item.ordered);
        if (out.length > 1) {
          out[out.length - 1] = out[out.length - 1].replace(/<\/li>$/, `${sub.html}</li>`);
        } else {
          out.push(`<li>${sub.html}</li>`);
        }
        i = sub.nextIdx;
        continue;
      }

      let bodyHtml;
      const checkMatch = item.text.match(/^\[([ xX])\]\s*(.*)$/);
      if (checkMatch) {
        const checked = checkMatch[1].toLowerCase() === "x";
        bodyHtml = `<span class="ai-md-check${checked ? " checked" : ""}" aria-hidden="true">${checked ? "✓" : ""}</span>${renderInlineFormattedText(checkMatch[2], ungroundedSet)}`;
      } else {
        bodyHtml = renderInlineFormattedText(item.text, ungroundedSet);
      }
      out.push(`<li>${bodyHtml}</li>`);
      i += 1;
    }
    out.push(`</${tag}>`);
    return { html: out.join(""), nextIdx: i };
  };

  let html = "";
  let idx = 0;
  while (idx < items.length) {
    const res = buildLevel(idx, items[idx].indent, items[idx].ordered);
    html += res.html;
    idx = res.nextIdx;
  }
  return html;
}

export function renderAssistantMarkdown(text, ungroundedSet = null) {
  const normalized = String(text || "").replace(/\r\n?/g, "\n");
  if (!normalized.trim()) return "";
  const lines = normalized.split("\n");
  const blocks = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // 1. Fenced code block (streaming-safe if unclosed at EOF)
    const fenceStart = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
    if (fenceStart) {
      const fenceChar = fenceStart[1][0];
      const fenceLen = fenceStart[1].length;
      const lang = fenceStart[2].trim().split(/\s+/)[0] || "";
      const closeRe = new RegExp(`^\\s{0,3}${fenceChar}{${fenceLen},}\\s*$`);
      const codeLines = [];
      i += 1;
      while (i < lines.length && !closeRe.test(lines[i])) {
        codeLines.push(lines[i]);
        i += 1;
      }
      const isClosed = i < lines.length && closeRe.test(lines[i]);
      if (isClosed) {
        i += 1;
      }
      const codeText = codeLines.join("\n");
      if (isMermaidLanguage(lang) && isClosed && codeText.trim()) {
        const esc = escapeHtml(codeText);
        blocks.push(
          `<div class="sw-ai-mermaid-block" data-mermaid="${esc}">` +
            `<div class="sw-ai-mermaid-head">` +
            `<span>${escapeHtml(lang)}</span>` +
            `<div class="sw-ai-mermaid-actions">` +
            `<button type="button" class="sw-mermaid-btn" data-toggle-mermaid="1">Code</button>` +
            `<button type="button" class="sw-mermaid-btn" data-copy-mermaid="${esc}">Copy</button>` +
            `</div></div>` +
            `<div class="sw-mermaid-render"><pre class="ai-md-pre"><code>${esc}</code></pre></div>` +
            `<pre class="ai-md-pre sw-mermaid-source" hidden><code>${esc}</code></pre>` +
            `</div>`
        );
        continue;
      }
      const headHtml = lang ? `<div class="ai-md-code-head">${escapeHtml(lang)}</div>` : "";
      blocks.push(
        `<div class="ai-md-codeblock">${headHtml}<pre class="ai-md-pre"><code>${escapeHtml(codeText)}</code></pre></div>`
      );
      continue;
    }

    // 1b. Display math block ($$...$$ or \[...\])
    const trimmedLine = line.trim();
    if (trimmedLine.startsWith("$$") || trimmedLine.startsWith("\\[")) {
      const openDelim = trimmedLine.startsWith("$$") ? "$$" : "\\[";
      const closeDelim = openDelim === "$$" ? "$$" : "\\]";
      if (trimmedLine.length >= 4 && trimmedLine.endsWith(closeDelim)) {
        const inner = trimmedLine.slice(2, trimmedLine.length - 2);
        if (!inner.includes(closeDelim)) {
          blocks.push(renderAiDisplayMathBlockHtml(inner));
          i += 1;
          continue;
        }
      }
      const mathLines = [];
      const firstTail = trimmedLine.slice(2).trimStart();
      if (firstTail) mathLines.push(firstTail);
      i += 1;
      while (i < lines.length) {
        const cur = lines[i];
        const curTrimmedEnd = cur.trimEnd();
        if (curTrimmedEnd.endsWith(closeDelim)) {
          const beforeClose = curTrimmedEnd.slice(0, curTrimmedEnd.length - 2).trimEnd();
          if (beforeClose) mathLines.push(beforeClose);
          i += 1;
          break;
        }
        mathLines.push(cur);
        i += 1;
      }
      blocks.push(renderAiDisplayMathBlockHtml(mathLines.join("\n")));
      continue;
    }

    // 2. Horizontal rule
    if (isHorizontalRuleLine(line)) {
      blocks.push('<hr class="ai-md-hr" />');
      i += 1;
      continue;
    }

    // 3. ATX Heading (# to ######)
    const heading = parseAtxHeading(line);
    if (heading) {
      blocks.push(
        `<h${heading.level} class="ai-md-h ai-md-h${heading.level}">${renderInlineFormattedText(heading.text, ungroundedSet)}</h${heading.level}>`
      );
      i += 1;
      continue;
    }

    // 4. Blockquote
    if (/^\s{0,3}>\s?/.test(line)) {
      const quoteLines = [];
      while (i < lines.length && /^\s{0,3}>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s{0,3}>\s?/, ""));
        i += 1;
      }
      blocks.push(
        `<blockquote class="ai-md-quote">${renderAssistantMarkdown(quoteLines.join("\n"), ungroundedSet)}</blockquote>`
      );
      continue;
    }

    // 5. GFM Table
    const aligns = i + 1 < lines.length && line.includes("|") ? parseTableAlignRow(lines[i + 1]) : null;
    if (aligns) {
      const headers = splitTableRow(line);
      const colCount = Math.max(headers.length, aligns.length);
      const theadCells = Array.from({ length: colCount }, (_, cIdx) => {
        const align = aligns[cIdx] || "left";
        const alignCls = align === "center" ? "ai-align-center" : align === "right" ? "ai-align-right" : "ai-align-left";
        return `<th class="${alignCls}">${renderInlineFormattedText(headers[cIdx] || "", ungroundedSet)}</th>`;
      }).join("");
      i += 2;
      const bodyRows = [];
      while (
        i < lines.length &&
        lines[i].trim() &&
        lines[i].includes("|") &&
        !/^\s{0,3}(?:`{3,}|~{3,}|#{1,6}\s|>\s?)/.test(lines[i])
      ) {
        const cells = splitTableRow(lines[i]);
        const rowHtml = Array.from({ length: colCount }, (_, cIdx) => {
          const align = aligns[cIdx] || "left";
          const alignCls = align === "center" ? "ai-align-center" : align === "right" ? "ai-align-right" : "ai-align-left";
          return `<td class="${alignCls}">${renderInlineFormattedText(cells[cIdx] || "", ungroundedSet)}</td>`;
        }).join("");
        bodyRows.push(`<tr>${rowHtml}</tr>`);
        i += 1;
      }
      blocks.push(
        `<div class="ai-md-table-wrap"><table class="ai-md-table"><thead><tr>${theadCells}</tr></thead><tbody>${bodyRows.join("")}</tbody></table></div>`
      );
      continue;
    }

    // 6. Ordered or Unordered List (with nested items + wrapped continuation lines)
    const firstList = parseListLine(line);
    if (firstList) {
      const items = [firstList];
      i += 1;
      while (i < lines.length) {
        const cur = lines[i];
        if (!cur.trim()) {
          if (i + 1 < lines.length && parseListLine(lines[i + 1])) {
            i += 1;
            continue;
          }
          break;
        }
        const nextItem = parseListLine(cur);
        if (nextItem) {
          items.push(nextItem);
          i += 1;
          continue;
        }
        if (
          /^\s{0,3}(?:`{3,}|~{3,}|#{1,6}\s|>\s?|\$\$|\\\[)/.test(cur) ||
          isHorizontalRuleLine(cur) ||
          (i + 1 < lines.length && cur.includes("|") && parseTableAlignRow(lines[i + 1]))
        ) {
          break;
        }
        items[items.length - 1].text += `\n${cur.trim()}`;
        i += 1;
      }
      blocks.push(renderListBlock(items, ungroundedSet));
      continue;
    }

    // 7. Paragraph
    const paraLines = [line];
    i += 1;
    while (i < lines.length) {
      const cur = lines[i];
      if (
        !cur.trim() ||
        /^\s{0,3}(?:`{3,}|~{3,}|#{1,6}\s|>\s?|\$\$|\\\[)/.test(cur) ||
        isHorizontalRuleLine(cur) ||
        parseListLine(cur) ||
        (i + 1 < lines.length && cur.includes("|") && parseTableAlignRow(lines[i + 1]))
      ) {
        break;
      }
      paraLines.push(cur);
      i += 1;
    }
    blocks.push(`<p class="ai-md-p">${renderInlineFormattedText(paraLines.join("\n"), ungroundedSet)}</p>`);
  }

  return blocks.join("");
}

function renderEditProposalCard(ops, msg, pIdx, fileBadgeHtml) {
  const status = msg.proposalStates?.[pIdx] || "pending";
  const summaryHtml = ops
    .map((op) => {
      if (op.op === "replace") {
        return `<div class="ai-op"><strong>Replace</strong> <code>${escapeHtml(op.block_id || "")}</code>: ${escapeHtml(summarizeBlockPayload(op.block).slice(0, 90))}</div>`;
      }
      if (op.op === "insert_after") {
        const count = op.blocks?.length || 0;
        return `<div class="ai-op"><strong>Insert ${count} block${count === 1 ? "" : "s"}</strong> after <code>${escapeHtml(op.block_id || "")}</code></div>`;
      }
      if (op.op === "append") {
        const count = op.blocks?.length || 0;
        return `<div class="ai-op"><strong>Append ${count} block${count === 1 ? "" : "s"}</strong></div>`;
      }
      return `<div class="ai-op"><strong>Delete</strong> <code>${escapeHtml(op.block_id || "")}</code></div>`;
    })
    .join("");

  let footerHtml = "";
  if (status === "accepted") {
    footerHtml = `<span class="ai-proposal-status accepted">Applied (Ctrl+Z to undo)</span>`;
  } else if (status === "rejected") {
    footerHtml = `<span class="ai-proposal-status rejected">Dismissed</span>`;
  } else {
    footerHtml = `
        <button class="ai-accept-btn" data-msg="${escapeHtml(msg.id)}" data-prop="${pIdx}" type="button">Accept edits</button>
        <button class="ai-reject-btn" data-msg="${escapeHtml(msg.id)}" data-prop="${pIdx}" type="button">Reject</button>
      `;
  }

  return `
      <div class="ai-proposal-card">
        <div class="ai-proposal-title">Proposed Page Edits (${ops.length})${fileBadgeHtml}</div>
        <div class="ai-proposal-ops">${summaryHtml}</div>
        <div class="ai-proposal-actions">${footerHtml}</div>
      </div>
    `;
}

function renderSkillProposalCard(proposal, msg, sIdx) {
  const status = msg.proposalStates?.[`skill-${sIdx}`] || "pending";
  const scopeLabel = proposal.scope === "global" ? "Global" : "Vault";
  const previewLines = proposal.body.split("\n").slice(0, 6).join("\n");
  const clippedPreview =
    previewLines.length > 260 ? `${previewLines.slice(0, 260).trimEnd()}…` : previewLines;

  let footerHtml = "";
  if (status === "accepted") {
    footerHtml = `<span class="ai-proposal-status accepted">Saved to Skill Bank</span>`;
  } else if (status === "accepted-pinned") {
    footerHtml = `<span class="ai-proposal-status accepted">Saved &amp; Pinned</span>`;
  } else if (status === "rejected") {
    footerHtml = `<span class="ai-proposal-status rejected">Dismissed</span>`;
  } else {
    const msgAttr = `data-msg="${escapeHtml(msg.id)}" data-skill-prop="${sIdx}"`;
    footerHtml = `
        <button class="ai-accept-btn" data-skill-action="save" ${msgAttr} type="button">Save Skill</button>
        <button class="ai-mini-btn ai-skill-save-pin-btn" data-skill-action="save-pin" ${msgAttr} type="button">Save &amp; Pin</button>
        <button class="ai-mini-btn" data-skill-action="edit" ${msgAttr} type="button">Edit</button>
        <button class="ai-reject-btn" data-skill-action="reject" ${msgAttr} type="button">Reject</button>
      `;
  }

  const descHtml = proposal.description
    ? `<div class="ai-skill-proposal-desc">${escapeHtml(proposal.description)}</div>`
    : "";

  return `
      <div class="ai-proposal-card ai-skill-proposal-card">
        <div class="ai-proposal-title ai-skill-proposal-title">
          ${SKILL_ICON_SVG}
          <span>Proposed Skill: @${escapeHtml(proposal.slug)}</span>
          <span class="ai-skill-scope">${scopeLabel}</span>
        </div>
        ${descHtml}
        <pre class="ai-skill-preview"><code>${escapeHtml(clippedPreview)}</code></pre>
        <div class="ai-proposal-actions">${footerHtml}</div>
      </div>
    `;
}

function recoveryBannerHtml(msg) {
  const visible = stripEditFences(msg.content || "").trim().length > 0;
  const recovery = streamRecovery(msg.finishReason, visible);
  if (!isTruncatedFinishReason(msg.finishReason, visible) || !recovery.showBanner) return "";
  const id = escapeHtml(msg.id || "");
  const buttons = [];
  if (recovery.canContinue) {
    buttons.push(
      `<button class="ai-mini-btn" data-stream-continue="${id}" type="button">Continue</button>`
    );
  }
  if (recovery.canRetry) {
    buttons.push(
      `<button class="ai-mini-btn" data-stream-retry="${id}" type="button">Retry</button>`
    );
  }
  const actions = buttons.length
    ? `<span class="ai-recovery-actions">${buttons.join("")}</span>`
    : "";
  return `<div class="ai-recovery-banner"><span>${escapeHtml(recovery.message)}</span>${actions}</div>`;
}

export function renderAssistantContentHtml(msg, isStreamingThisMsg = false) {
  const text = msg.content || "";
  const parts = [];
  const toolTraceHtml = renderToolCallsHtml(msg, isStreamingThisMsg);
  if (toolTraceHtml) {
    parts.push(toolTraceHtml);
  }
  const approvals = Array.isArray(msg?.pendingApprovals) ? msg.pendingApprovals : [];
  for (const ap of approvals) {
    const status = ap.status || "pending";
    const statusText =
      status === "allowed" ? "Allowed" : status === "denied" ? "Denied" : "";
    const btns =
      status === "pending"
        ? `<button type="button" class="ai-accept-btn" data-approval-msg="${escapeHtml(msg.id || "")}" data-approval-id="${escapeHtml(ap.id)}" data-approval-decision="allow">Allow</button><button type="button" class="ai-reject-btn" data-approval-msg="${escapeHtml(msg.id || "")}" data-approval-id="${escapeHtml(ap.id)}" data-approval-decision="deny">Deny</button>`
        : `<span class="ai-approval-status">${escapeHtml(statusText)}</span>`;
    parts.push(`
      <div class="ai-approval-card is-${escapeHtml(status)}">
        <div class="ai-approval-reason">${escapeHtml(ap.reason || "Allow web request?")}</div>
        <div class="ai-approval-target"><code>${escapeHtml(ap.target || "")}</code></div>
        <div class="ai-approval-actions">${btns}</div>
      </div>
    `);
  }
  const ungroundedSet =
    !isStreamingThisMsg && Array.isArray(msg?.evidencePaths)
      ? new Set(
          ungroundedTargets(text, msg.evidencePaths).map((t) => normalizeCitationTarget(t))
        )
      : null;
  const allFences = [
    ...extractEditFences(text).map((f, idx) => ({ ...f, kind: "edit", idx })),
    ...extractSkillFences(text).map((f, idx) => ({ ...f, kind: "skill", idx })),
  ].sort((a, b) => a.start - b.start);

  const fileBadgeHtml = msg.sourceFile
    ? ` <span class="ai-proposal-file" title="Target note">${escapeHtml(msg.sourceFile)}</span>`
    : "";
  let lastIdx = 0;

  for (const fence of allFences) {
    if (fence.start > lastIdx) {
      parts.push(`<div class="ai-text">${renderAssistantMarkdown(text.slice(lastIdx, fence.start), ungroundedSet)}</div>`);
    }

    if (fence.kind === "edit") {
      const ops = parseEditOps(fence.rawJson);
      if (ops) {
        parts.push(renderEditProposalCard(ops, msg, fence.idx, fileBadgeHtml));
      } else {
        parts.push(`<pre class="ai-code-preview"><code>${escapeHtml(fence.rawJson)}</code></pre>`);
      }
    } else {
      const proposal = parseSkillProposal(fence.rawJson);
      if (proposal) {
        parts.push(renderSkillProposalCard(proposal, msg, fence.idx));
      } else {
        parts.push(`<pre class="ai-code-preview"><code>${escapeHtml(fence.rawJson)}</code></pre>`);
      }
    }

    lastIdx = fence.end;
  }

  if (lastIdx < text.length) {
    const remainder = text.slice(lastIdx);
    const openMatch = isStreamingThisMsg ? remainder.match(/```skillweaver-(edits|skill)\b/i) : null;
    if (openMatch) {
      const before = remainder.slice(0, openMatch.index);
      if (before.trim()) {
        parts.push(`<div class="ai-text">${renderAssistantMarkdown(before, ungroundedSet)}</div>`);
      }
      const isSkill = openMatch[1].toLowerCase() === "skill";
      parts.push(`
          <div class="ai-proposal-card ai-proposal-streaming${isSkill ? " ai-skill-proposal-card" : ""}">
            <div class="ai-proposal-title">${isSkill ? "Drafting skill…" : `Drafting page edits…${fileBadgeHtml}`}</div>
            <div class="ai-thinking">${isSkill ? "Preparing reusable SKILL.md instructions…" : "Preparing structured block changes…"}</div>
          </div>
        `);
    } else {
      parts.push(`<div class="ai-text">${renderAssistantMarkdown(remainder, ungroundedSet)}</div>`);
    }
  }

  const toolEditProposals = Array.isArray(msg?.toolEditProposals) ? msg.toolEditProposals : [];
  for (let tIdx = 0; tIdx < toolEditProposals.length; tIdx++) {
    const tp = toolEditProposals[tIdx];
    const ops = Array.isArray(tp?.ops) ? tp.ops : parseEditOps(tp?.rawJson || "");
    if (ops) {
      parts.push(renderEditProposalCard(ops, msg, `t${tIdx}`, fileBadgeHtml));
    }
  }

  if (!isStreamingThisMsg && msg.finishReason === "tool_round_limit") {
    parts.push(
      `<div class="ai-truncation-warn">Reached the maximum Vault Tools round limit.</div>`
    );
  } else if (!isStreamingThisMsg) {
    const banner = recoveryBannerHtml(msg);
    if (banner) parts.push(banner);
  }

  return parts.join("") || `<span class="ai-thinking">Thinking…</span>`;
}
