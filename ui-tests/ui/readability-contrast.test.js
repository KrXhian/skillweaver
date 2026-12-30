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

const ROOT = path.resolve(import.meta.dirname, "../..");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");

function extractVars(css, blockRe) {
  const m = css.match(blockRe);
  assert.ok(m, `Missing CSS block matching ${blockRe}`);
  const vars = {};
  for (const vm of m[1].matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    vars[vm[1]] = vm[2].trim();
  }
  return vars;
}

function resolveColor(val, vars, bg = [255, 255, 255]) {
  let s = String(val).trim();
  const varMatch = s.match(/^var\((--[a-z0-9-]+)(?:,\s*([^)]+))?\)$/i);
  if (varMatch) {
    s = vars[varMatch[1]] ?? varMatch[2];
    return resolveColor(s, vars, bg);
  }
  if (s.startsWith("#")) {
    let hex = s.slice(1);
    if (hex.length === 3) hex = hex.split("").map((c) => c + c).join("");
    return [
      parseInt(hex.slice(0, 2), 16),
      parseInt(hex.slice(2, 4), 16),
      parseInt(hex.slice(4, 6), 16),
    ];
  }
  const rgba = s.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([0-9.]+))?\s*\)$/i);
  if (rgba) {
    const a = rgba[4] === undefined ? 1 : Number(rgba[4]);
    return [
      Math.round(Number(rgba[1]) * a + bg[0] * (1 - a)),
      Math.round(Number(rgba[2]) * a + bg[1] * (1 - a)),
      Math.round(Number(rgba[3]) * a + bg[2] * (1 - a)),
    ];
  }
  throw new Error(`Unsupported color: ${val}`);
}

function relLum([r, g, b]) {
  const ch = (v) => {
    const x = v / 255;
    return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b);
}

function contrast(fg, bg) {
  const l1 = relLum(fg);
  const l2 = relLum(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

test("Item 4 & 5: WCAG contrast ratios across Morning, Afternoon, and Night", () => {
  const baseCss = read("ui/styles/base.css");
  const morning = extractVars(baseCss, /:root,\s*html\[data-time="morning"\]\s*\{([\s\S]*?)\n\}/);
  const afternoon = { ...morning, ...extractVars(baseCss, /html\[data-time="afternoon"\]\s*\{([\s\S]*?)\n\}/) };
  const night = { ...morning, ...extractVars(baseCss, /html\[data-time="night"\]\s*\{([\s\S]*?)\n\}/) };

  const themes = [
    { name: "Morning", vars: morning, isLight: true, shellBottom: "#78c4cb", pillBg: "rgba(252, 254, 253, 0.92)", ghost: "#8a4a6b" },
    { name: "Afternoon", vars: afternoon, isLight: true, shellBottom: "#5e8f9b", pillBg: "rgba(255, 253, 249, 0.92)", ghost: "#8a4a6b" },
    { name: "Night", vars: night, isLight: false, shellBottom: "#11202e", pillBg: "rgba(30, 42, 59, 0.90)", ghost: "#f2cf7e" },
  ];

  for (const t of themes) {
    const v = t.vars;
    const canvas = resolveColor(v["--bg-canvas"], v);
    const surface = resolveColor(v["--bg-surface"], v);
    const codeBg = resolveColor(v["--bg-code"], v);
    const accentBg = resolveColor(v["--accent-bg"], v, surface);
    const pillBg = resolveColor(t.pillBg, v, resolveColor(v["--sw-graph-bg"], v));

    const checks = [
      ["text-muted on canvas", v["--text-muted"], canvas, 4.5],
      ["text-muted on surface", v["--text-muted"], surface, 4.5],
      ["sw-ink-muted on canvas", v["--sw-ink-muted"], canvas, 4.5],
      ["accent-text on canvas", v["--accent-text"], canvas, 4.5],
      ["accent-text on surface", v["--accent-text"], surface, 4.5],
      ["accent-text on accent-bg", v["--accent-text"], accentBg, 4.5],
      ["accent-text on code", v["--accent-text"], codeBg, 4.5],
      ["accent-btn text on bg", v["--sw-accent-btn-text"], resolveColor(v["--sw-accent-btn-bg"], v), 4.5],
      ["danger on canvas", v["--danger"], canvas, 4.5],
      ["danger-btn text on danger", v["--sw-danger-btn-text"], resolveColor(v["--danger"], v), 4.5],
      ["switch off vs white knob", v["--sw-switch-off-bg"], [255, 255, 255], 3.0],
      ["switch on vs on-thumb", v["--accent"], resolveColor(v["--sw-switch-on-thumb"], v), 3.0],
      ["sidebar shell-text on shell bottom", v["--sw-shell-text"], resolveColor(t.shellBottom, v), 4.5],
      ["graph label textPrimary on pillBg", v["--text-primary"], pillBg, 4.5],
      ["graph ghostColor on pillBg", t.ghost, pillBg, 4.5],
    ];

    if (t.isLight) {
      const addTint = resolveColor("rgba(34, 197, 94, 0.16)", v, surface);
      checks.push(
        ["history add chip", "#166534", addTint, 4.5],
        ["diff add on code", "#166534", codeBg, 4.5],
        ["ansi-red on code", "#b91c1c", codeBg, 4.5],
        ["ansi-green on code", "#166534", codeBg, 4.5],
        ["ansi-yellow on code", "#854d0e", codeBg, 4.5],
        ["ansi-cyan on code", "#155e75", codeBg, 4.5],
        ["ansi-gray on code", "#4b5563", codeBg, 4.5]
      );
    } else {
      const addTint = resolveColor("rgba(34, 197, 94, 0.16)", v, surface);
      const delTint = resolveColor("rgba(239, 68, 68, 0.14)", v, surface);
      checks.push(
        ["Night history add chip", "#4ade80", addTint, 4.5],
        ["Night history del chip", "#fca5a5", delTint, 4.5]
      );
    }

    for (const [label, fgRaw, bgRgb, minRatio] of checks) {
      const ratio = contrast(resolveColor(fgRaw, v, bgRgb), bgRgb);
      assert.ok(
        ratio >= minRatio,
        `${t.name} ${label}: ratio ${ratio.toFixed(2)} < ${minRatio}`
      );
    }
  }

  // Font sizes & unfaded sidebar labels
  const shellCss = read("ui/styles/shell.css");
  assert.match(shellCss, /\.settings-row-desc\s*\{[^}]*font-size:\s*12\.5px;/);
  assert.match(shellCss, /\.settings-theme-desc\s*\{[^}]*font-size:\s*12px;/);
  assert.match(shellCss, /\.tod-label\s*\{[^}]*opacity:\s*1;/);
  assert.match(shellCss, /\.sidebar-settings-kbd\s*\{[^}]*opacity:\s*1;/);

  // Graph ghostColor distinct in Morning and Afternoon
  const renderer = read("ui/graph/renderer-2d.js");
  assert.match(renderer, /ghostColor:\s*isLight\s*\?\s*"#8a4a6b"\s*:\s*"#f2cf7e"/);
  assert.doesNotMatch(baseCss, /--sw-graph-node-\d+:\s*#8a4a6b/i);

  // F3: remaining contrast checks across Morning, Afternoon, and Night
  const editorCss = read("ui/styles/editor.css");
  const aiCss = read("ui/styles/ai.css");
  assert.match(editorCss, /\.table-expand-btn\s*\{[^}]*opacity:\s*0;/);
  assert.match(editorCss, /\.block-table-wrap\.is-hovered\s+\.table-expand-btn/);
  assert.match(editorCss, /\.block-table-wrap:focus-within\s+\.table-expand-btn/);
  assert.doesNotMatch(editorCss, /\.table-add-both-btn\s*\{[^}]*opacity:\s*0\.\d+/);
  assert.match(editorCss, /html\[data-time="night"\]\s*\.inline-highlight\s*\{[^}]*color:\s*var\(--text-primary\);/);
  assert.match(aiCss, /html\[data-theme="light"\]\s*\.ai-chip\.ai-tools-chip\.active\s*\{[^}]*color:\s*#065f46;/);

  for (const t of themes) {
    const v = t.vars;
    const codeBg = resolveColor(v["--bg-code"], v);
    const surface = resolveColor(v["--bg-surface"], v);
    const canvas = resolveColor(v["--bg-canvas"], v);

    const extraChecks = [
      ["table expand btn on surface", v["--text-muted"], surface, 4.5],
      ["syntax comment on code", v["--hl-comment"], codeBg, 4.5],
      ["syntax punctuation on code", v["--hl-punctuation"], codeBg, 4.5],
      ["Option B FAB bg vs canvas", v["--sw-fab-bg"], canvas, 3.0],
      ["Option B FAB ink vs bg", v["--sw-fab-ink"], resolveColor(v["--sw-fab-bg"], v), 4.5],
      ["kbd text on surface", v["--text-secondary"], surface, 4.5],
    ];
    if (t.isLight) {
      const toolsTint = resolveColor("rgba(5, 150, 105, 0.10)", v, surface);
      extraChecks.push(["light vault tools chip", "#065f46", toolsTint, 4.5]);
    } else {
      const hlCanvas = resolveColor("rgba(250, 204, 21, 0.32)", v, canvas);
      const hlSurface = resolveColor("rgba(250, 204, 21, 0.32)", v, surface);
      extraChecks.push(
        ["night inline highlight on canvas", v["--text-primary"], hlCanvas, 4.5],
        ["night inline highlight on surface", v["--text-primary"], hlSurface, 4.5],
        ["night unchecked checkbox border vs canvas", v["--sw-switch-off-bg"], canvas, 3.0],
        ["night unchecked checkbox border vs code", v["--sw-switch-off-bg"], codeBg, 3.0]
      );
    }
    for (const [label, fgRaw, bgRgb, minRatio] of extraChecks) {
      const ratio = contrast(resolveColor(fgRaw, v, bgRgb), bgRgb);
      assert.ok(
        ratio >= minRatio,
        `${t.name} ${label}: ratio ${ratio.toFixed(2)} < ${minRatio}`
      );
    }

    // Read Mode topbar button, highlight hint, and toast action button contrast
    const shellBg = resolveColor(v["--sw-shell-bg"], v);
    const activeReadBg = resolveColor(v["--sw-shell-active"], v, shellBg);
    const hintBtnBg = resolveColor(v["--sw-accent-btn-bg"], v);
    const popoverBg = resolveColor(v["--bg-popover"], v);
    const readChecks = [
      ["read mode active btn on topbar", v["--sw-shell-text"], activeReadBg, 4.5],
      ["read mode hint btn", v["--sw-accent-btn-text"], hintBtnBg, 4.5],
      ["toast action btn on popover", v["--accent-text"], popoverBg, 4.5],
      ["workspace popover text", v["--sw-ink"], popoverBg, 4.5],
      ["workspace popover muted", v["--sw-ink-muted"], popoverBg, 4.5],
      ["workspace popover active row", v["--sw-ink"], resolveColor(v["--bg-active"], v), 4.5],
    ];
    for (const [label, fgRaw, bgRgb, minRatio] of readChecks) {
      const ratio = contrast(resolveColor(fgRaw, v, bgRgb), bgRgb);
      assert.ok(
        ratio >= minRatio,
        `${t.name} ${label}: ratio ${ratio.toFixed(2)} < ${minRatio}`
      );
    }
  }
});
