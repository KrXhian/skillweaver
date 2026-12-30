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

import { highlightCode } from "./highlight.js";
import { escapeHtml } from "./inline.js";

/**
 * Offline lazy-loaded Mermaid SVG diagram renderer with theme tracking and serialized queue.
 */

const MERMAID_CACHE_MAX = 48;
const MERMAID_CACHE_MAX_BYTES = 4 * 1024 * 1024;
const svgCache = new Map();
let svgCacheBytes = 0;

function estimateSvgBytes(svg) {
  return String(svg || "").length * 2;
}

let mermaidLoadPromise = null;
let initializedTheme = null;
let renderSeq = 0;
let renderQueue = Promise.resolve();

export function isMermaidLanguage(lang) {
  const clean = String(lang || "").trim().split(/\s+/)[0].toLowerCase();
  return clean === "mermaid" || clean === "mmd";
}

export function isMermaidReady() {
  return (
    typeof window !== "undefined" &&
    typeof window.mermaid?.render === "function" &&
    typeof window.mermaid?.initialize === "function"
  );
}

export function getMermaidTheme() {
  if (typeof document === "undefined") return "dark";
  const time = document.documentElement?.getAttribute("data-time");
  if (time === "morning" || time === "afternoon") return "default";
  if (time === "night") return "dark";
  return document.documentElement?.getAttribute("data-theme") === "light" ? "default" : "dark";
}

function cacheRemember(key, svg) {
  const bytes = estimateSvgBytes(svg);
  if (bytes > MERMAID_CACHE_MAX_BYTES) return;
  if (svgCache.has(key)) {
    svgCacheBytes = Math.max(0, svgCacheBytes - estimateSvgBytes(svgCache.get(key)));
    svgCache.delete(key);
  }
  svgCache.set(key, svg);
  svgCacheBytes += bytes;
  while ((svgCache.size > MERMAID_CACHE_MAX || svgCacheBytes > MERMAID_CACHE_MAX_BYTES) && svgCache.size > 0) {
    const oldest = svgCache.keys().next().value;
    svgCacheBytes = Math.max(0, svgCacheBytes - estimateSvgBytes(svgCache.get(oldest)));
    svgCache.delete(oldest);
  }
}

export function clearMermaidCache() {
  svgCache.clear();
  svgCacheBytes = 0;
  initializedTheme = null;
}

/**
 * Lazily injects vendored Mermaid JS once on the first diagram block.
 * Zero network requests, zero CDN URLs, zero RAM overhead on diagram-free notes.
 */
export function ensureMermaidLoaded() {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return Promise.resolve(null);
  }
  if (isMermaidReady()) {
    return Promise.resolve(window.mermaid);
  }
  if (mermaidLoadPromise) {
    return mermaidLoadPromise;
  }

  mermaidLoadPromise = new Promise((resolve, reject) => {
    const head = document.head || document.documentElement;
    const existingScript = head.querySelector('script[data-sw-mermaid="js"]');
    if (existingScript) {
      if (isMermaidReady()) {
        resolve(window.mermaid);
        return;
      }
      existingScript.addEventListener("load", () => resolve(window.mermaid), { once: true });
      existingScript.addEventListener(
        "error",
        () => {
          mermaidLoadPromise = null;
          reject(new Error("Failed to load vendored Mermaid script"));
        },
        { once: true }
      );
      return;
    }

    const script = document.createElement("script");
    script.src = "vendor/mermaid/mermaid.min.js";
    script.async = true;
    script.dataset.swMermaid = "js";
    script.addEventListener("load", () => resolve(window.mermaid), { once: true });
    script.addEventListener(
      "error",
      () => {
        mermaidLoadPromise = null;
        reject(new Error("Failed to load vendored Mermaid script"));
      },
      { once: true }
    );
    head.appendChild(script);
  });

  return mermaidLoadPromise;
}

function removeOrphanRenderNodes(id) {
  if (typeof document === "undefined" || !id) return;
  try {
    document.getElementById(id)?.remove?.();
    document.getElementById(`d${id}`)?.remove?.();
  } catch {
    // Ignore DOM cleanup failure
  }
}

/**
 * Strips external image/style network references (`http:`, `https:`, `//`, `@import`)
 * from Mermaid diagram source before calling `mermaid.render()` so temporary
 * HTML-label measurement nodes never trigger browser requests or CSP violations.
 */
export function sanitizeMermaidSource(code) {
  let out = String(code || "");
  if (!out) return out;
  out = out.replace(/<img\b[^>]*>/gi, (tag) =>
    /\bsrc\s*=\s*(?:"\s*(?:https?:|\/\/)|'\s*(?:https?:|\/\/)|(?:https?:|\/\/))/i.test(tag) ||
    !/\bsrc\s*=/i.test(tag)
      ? ""
      : tag
  );
  out = out.replace(/<image\b[^>]*>/gi, (tag) =>
    /\b(?:xlink:)?href\s*=\s*(?:"\s*(?:https?:|\/\/)|'\s*(?:https?:|\/\/)|(?:https?:|\/\/))/i.test(tag)
      ? ""
      : tag
  );
  out = out.replace(
    /\b(href|xlink:href|src)\s*=\s*(?:"\s*(?:https?:|\/\/)[^"]*"|'\s*(?:https?:|\/\/)[^']*'|(?:https?:|\/\/)[^\s>"']+)/gi,
    '$1=""'
  );
  out = out.replace(/@import\b[^;]*(?:;|$)/gi, "");
  out = out.replace(/url\(\s*(?:["'])?\s*(?:https?:|\/\/)[^)]*\)/gi, "none");
  return out;
}

/**
 * Strips external image/style network references (`http:`, `https:`, `//`, `@import`)
 * from generated Mermaid SVGs so diagrams never trigger implicit remote requests.
 */
export function sanitizeMermaidSvg(svgText) {
  let out = String(svgText || "");
  if (!out) return out;
  out = out.replace(/<img\b[^>]*>/gi, (tag) =>
    /\bsrc\s*=\s*(?:"\s*(?:https?:|\/\/)|'\s*(?:https?:|\/\/)|(?:https?:|\/\/))/i.test(tag)
      ? ""
      : tag
  );
  out = out.replace(
    /\b(href|xlink:href|src)\s*=\s*(?:"\s*(?:https?:|\/\/)[^"]*"|'\s*(?:https?:|\/\/)[^']*')/gi,
    '$1=""'
  );
  out = out.replace(/@import\b[^;]*(?:;|$)/gi, "");
  out = out.replace(/url\(\s*(?:["'])?\s*(?:https?:|\/\/)[^)]*\)/gi, "none");
  return out;
}

/**
 * Serializes Mermaid rendering calls, tracks Light/Dark theme initialization,
 * and caches compiled SVGs by theme + diagram source.
 */
export function renderMermaidToSvg(code) {
  const trimmed = String(code || "").trim();
  if (!trimmed) {
    return Promise.resolve({ ok: false, error: "Empty diagram" });
  }

  const theme = getMermaidTheme();
  const cacheKey = `${theme}|${trimmed}`;
  if (svgCache.has(cacheKey)) {
    const cached = svgCache.get(cacheKey);
    cacheRemember(cacheKey, cached);
    return Promise.resolve({ ok: true, svg: cached });
  }

  const task = renderQueue.then(async () => {
    if (!isMermaidReady()) {
      await ensureMermaidLoaded();
    }
    if (!isMermaidReady()) {
      return { ok: false, error: "Mermaid renderer unavailable" };
    }

    const activeTheme = getMermaidTheme();
    const activeKey = `${activeTheme}|${trimmed}`;
    if (svgCache.has(activeKey)) {
      const cached = svgCache.get(activeKey);
      cacheRemember(activeKey, cached);
      return { ok: true, svg: cached };
    }

    if (initializedTheme !== activeTheme) {
      window.mermaid.initialize({
        startOnLoad: false,
        securityLevel: "strict",
        suppressErrorRendering: true,
        theme: activeTheme,
        flowchart: { useMaxWidth: true, htmlLabels: true },
        fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Inter, sans-serif',
      });
      initializedTheme = activeTheme;
    }

    const id = `sw-mmd-${++renderSeq}`;
    try {
      const safeSource = sanitizeMermaidSource(trimmed);
      const out = await window.mermaid.render(id, safeSource);
      const rawSvg = typeof out === "string" ? out : String(out?.svg || "");
      const svg = sanitizeMermaidSvg(rawSvg);
      if (!svg) {
        return { ok: false, error: "Mermaid produced empty output" };
      }
      cacheRemember(activeKey, svg);
      return { ok: true, svg };
    } catch (err) {
      const msg = err?.str || err?.message || "Invalid Mermaid syntax";
      return { ok: false, error: String(msg) };
    } finally {
      removeOrphanRenderNodes(id);
    }
  });

  renderQueue = task.catch(() => {});
  return task;
}

/**
 * Upgrades `[data-mermaid]` elements inside `container` using lazy-loaded Mermaid.
 * Returns immediately without loading Mermaid when no diagrams need rendering.
 */
export async function hydrateMermaidElements(container, { force = false } = {}) {
  if (!container || typeof container.querySelectorAll !== "function") return;
  const theme = getMermaidTheme();
  const targets = Array.from(container.querySelectorAll("[data-mermaid]")).filter(
    (el) => force || el.dataset.mermaidRendered !== theme
  );
  if (targets.length === 0) return;

  try {
    await ensureMermaidLoaded();
  } catch {
    return;
  }

  for (const el of targets) {
    if (!el.isConnected) continue;
    const raw = el.dataset.mermaid || "";
    const slot = el.querySelector(".sw-mermaid-render") || el;
    const res = await renderMermaidToSvg(raw);
    if (!el.isConnected) continue;
    if (res.ok) {
      slot.innerHTML = sanitizeMermaidSvg(res.svg);
    } else {
      const highlighted = highlightCode(raw, "mermaid");
      slot.innerHTML = `<div class="sw-mermaid-error">${escapeHtml(
        res.error || "Invalid Mermaid syntax"
      )}</div><pre class="code-highlight"><code>${highlighted}</code></pre>`;
    }
    const cardZoomBtn = el.closest?.(".block-mermaid-card")?.querySelector?.(".mermaid-zoom-btn");
    if (cardZoomBtn) {
      cardZoomBtn.hidden = !(res.ok && slot.querySelector("svg"));
    }
    el.dataset.mermaidRendered = theme;
  }
}

/**
 * Re-renders visible Mermaid diagrams when the app theme changes, without loading Mermaid if idle.
 */
export function refreshMermaidTheme() {
  if (!isMermaidReady() || typeof document === "undefined") return;
  if (!document.querySelector("[data-mermaid]")) return;
  hydrateMermaidElements(document, { force: true });
}

/**
 * Shared delegated click handler for AI chat and Inline AI Mermaid blocks (Code/Diagram toggle & Copy).
 */
export async function handleMermaidBlockClick(e, onToast = null) {
  const copyBtn = e.target?.closest?.("[data-copy-mermaid]");
  if (copyBtn) {
    const code = copyBtn.dataset.copyMermaid || "";
    try {
      await navigator.clipboard.writeText(code);
      copyBtn.textContent = "Copied!";
      onToast?.("Copied Mermaid");
      setTimeout(() => {
        if (copyBtn.isConnected) copyBtn.textContent = "Copy";
      }, 1200);
    } catch {
      // Ignore clipboard failure
    }
    return true;
  }

  const toggleBtn = e.target?.closest?.("[data-toggle-mermaid]");
  if (toggleBtn) {
    const wrap = toggleBtn.closest(".sw-ai-mermaid-block");
    if (!wrap) return true;
    const renderSlot = wrap.querySelector(".sw-mermaid-render");
    const sourceSlot = wrap.querySelector(".sw-mermaid-source");
    const showSource = !wrap.classList.contains("is-source");
    wrap.classList.toggle("is-source", showSource);
    if (renderSlot) renderSlot.hidden = showSource;
    if (sourceSlot) sourceSlot.hidden = !showSource;
    toggleBtn.textContent = showSource ? "Diagram" : "Code";
    return true;
  }

  return false;
}
