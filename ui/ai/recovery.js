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
 * Pure helpers for cut-off replies and citation checks.
 * No DOM access: the WebView loads this as an ES module, and Node tests import it directly.
 */

export function streamRecovery(finishReason, hasVisibleText) {
  const reason = finishReason == null ? "" : String(finishReason);
  if ((reason === "length" || reason === "stream_interrupted") && hasVisibleText === true) {
    return {
      showBanner: true,
      canContinue: true,
      canRetry: true,
      message: "Reply cut off. Continue or Retry.",
    };
  }
  if (reason === "stream_interrupted" && hasVisibleText === false) {
    return {
      showBanner: true,
      canContinue: false,
      canRetry: true,
      message: "Reply came back empty. Retry.",
    };
  }
  return {
    showBanner: false,
    canContinue: false,
    canRetry: false,
    message: "",
  };
}

function citationTarget(raw) {
  let target = String(raw || "").trim();
  const pipe = target.indexOf("|");
  if (pipe >= 0) target = target.slice(0, pipe).trim();
  const hash = target.indexOf("#");
  if (hash >= 0) target = target.slice(0, hash).trim();
  target = target.replace(/\\/g, "/");
  if (target.startsWith("./")) target = target.slice(2);
  return target;
}

function normalizeCitation(raw) {
  return citationTarget(raw).toLowerCase();
}

function isGroundedTarget(target, evidence) {
  if (!target) return true;
  const bare = target.endsWith(".md") ? target.slice(0, -3) : target;
  const base = bare.split("/").pop() || bare;
  for (const ev of evidence) {
    const evBare = ev.endsWith(".md") ? ev.slice(0, -3) : ev;
    const evBase = evBare.split("/").pop() || evBare;
    if (ev === target || evBare === bare || evBare === target || ev === bare) return true;
    if (base && (evBase === base || evBare === base || ev.endsWith(`/${base}`) || ev.endsWith(`/${base}.md`))) {
      return true;
    }
  }
  return false;
}

/**
 * Wikilink targets and `.md` paths in `answerText` that are absent from `evidencePaths`.
 * Returned strings keep the note target (alias and heading stripped) so the UI can underline them.
 */
export function ungroundedTargets(answerText, evidencePaths) {
  const text = String(answerText || "");
  const evidence = (Array.isArray(evidencePaths) ? evidencePaths : [])
    .map(normalizeCitation)
    .filter(Boolean);
  const out = [];
  const seen = new Set();

  function consider(raw) {
    const display = citationTarget(raw);
    const norm = display.toLowerCase();
    if (!norm || seen.has(norm)) return;
    if (isGroundedTarget(norm, evidence)) return;
    seen.add(norm);
    out.push(display);
  }

  for (const match of text.matchAll(/\[\[([^\]\n]+)\]\]/g)) {
    consider(match[1]);
  }
  for (const match of text.matchAll(/(?:^|[\s"'`(])((?:[\w.-]+\/)*[\w.-]+\.md)\b/gi)) {
    consider(match[1]);
  }
  return out;
}
