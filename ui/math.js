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
 * Offline lazy-loaded KaTeX engine, currency-safe inline math detector,
 * built-in LaTeX command autocomplete, and smart math pair helpers.
 */

const MAX_MATH_CACHE_CHARS = 1_048_576; // ~2 MiB UTF-16 ceiling for rendered KaTeX HTML
const FONT_LOAD_TIMEOUT_MS = 350;
const VISIBLE_FRAME_BUDGET_MS = 3;
const IDLE_FRAME_BUDGET_MS = 2;

let katexLoadPromise = null;
let katexAssetsReady = false;
const ownerStates = new Map();
let warmupGen = 0;
let warmupHandle = null;
let warmupIsTimeout = false;

const mathHtmlCache = new Map();
let mathCacheChars = 0;

function escapeAttrAndHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function rememberMathHtml(key, html) {
  if (!html || html.length > MAX_MATH_CACHE_CHARS) return;
  if (mathHtmlCache.has(key)) {
    const prev = mathHtmlCache.get(key) || "";
    mathCacheChars = Math.max(0, mathCacheChars - prev.length);
    mathHtmlCache.delete(key);
  }
  mathHtmlCache.set(key, html);
  mathCacheChars += html.length;
  while (mathCacheChars > MAX_MATH_CACHE_CHARS && mathHtmlCache.size > 0) {
    const oldestKey = mathHtmlCache.keys().next().value;
    const oldestVal = mathHtmlCache.get(oldestKey) || "";
    mathCacheChars = Math.max(0, mathCacheChars - oldestVal.length);
    mathHtmlCache.delete(oldestKey);
  }
}

export function getCachedMathHtml(latex, displayMode = false) {
  const raw = String(latex || "");
  if (!raw.trim()) return "";
  const key = `${displayMode ? "1" : "0"}\0${raw}`;
  const cached = mathHtmlCache.get(key);
  if (cached === undefined) return null;
  mathHtmlCache.delete(key);
  mathHtmlCache.set(key, cached);
  return cached;
}

export function cancelMathCacheWarmup() {
  warmupGen += 1;
  if (warmupHandle !== null) {
    if (!warmupIsTimeout && typeof cancelIdleCallback === "function") {
      cancelIdleCallback(warmupHandle);
    } else {
      clearTimeout(warmupHandle);
    }
    warmupHandle = null;
    warmupIsTimeout = false;
  }
}

/**
 * Incrementally warms the in-memory KaTeX HTML cache using <= 2 ms idle slices
 * with zero DOM mutations, stopping completely once all items are cached.
 */
export function scheduleMathCacheWarmup(items, { shouldContinue = null } = {}) {
  cancelMathCacheWarmup();
  if (!Array.isArray(items) || items.length === 0) return;
  const gen = warmupGen;
  let idx = 0;

  const scheduleNext = () => {
    if (gen !== warmupGen || idx >= items.length) return;
    if (typeof requestIdleCallback === "function") {
      warmupIsTimeout = false;
      warmupHandle = requestIdleCallback(runSlice, { timeout: 250 });
    } else {
      warmupIsTimeout = true;
      warmupHandle = setTimeout(runSlice, 16);
    }
  };

  const runSlice = () => {
    warmupHandle = null;
    warmupIsTimeout = false;
    if (gen !== warmupGen || !isKatexReady()) return;
    if (shouldContinue && !shouldContinue()) return;
    if (typeof document !== "undefined" && document.hidden) return;
    const nowMs =
      typeof performance !== "undefined" && typeof performance.now === "function"
        ? performance.now()
        : Date.now();
    const start = nowMs;
    while (idx < items.length) {
      const item = items[idx++];
      if (!item || !item.latex) continue;
      if (getCachedMathHtml(item.latex, item.displayMode) === null) {
        renderMathToHtml(item.latex, item.displayMode);
        const elapsed =
          (typeof performance !== "undefined" && typeof performance.now === "function"
            ? performance.now()
            : Date.now()) - start;
        if (elapsed >= IDLE_FRAME_BUDGET_MS) {
          scheduleNext();
          return;
        }
      }
    }
  };

  if (isKatexReady()) {
    scheduleNext();
  } else {
    ensureKatexLoaded()
      .then(() => {
        if (gen === warmupGen) scheduleNext();
      })
      .catch(() => {});
  }
}

export function clearMathCache() {
  cancelMathCacheWarmup();
  mathHtmlCache.clear();
  mathCacheChars = 0;
}

export function isKatexReady() {
  if (typeof window === "undefined" || !window.katex?.renderToString) {
    return false;
  }
  if (katexLoadPromise && !katexAssetsReady) {
    return false;
  }
  return true;
}

function waitForStylesheet(head) {
  let link = head.querySelector('link[data-sw-katex="css"]');
  if (!link) {
    link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = "vendor/katex/katex.min.css";
    link.dataset.swKatex = "css";
    head.appendChild(link);
  }
  if (link.sheet) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const done = () => resolve();
    link.addEventListener("load", done, { once: true });
    link.addEventListener("error", done, { once: true });
    setTimeout(done, FONT_LOAD_TIMEOUT_MS);
  });
}

function waitForKatexFonts() {
  if (typeof document === "undefined" || !document.fonts || typeof document.fonts.load !== "function") {
    return Promise.resolve();
  }
  const fontPromises = Promise.allSettled([
    document.fonts.load("1em KaTeX_Main"),
    document.fonts.load("1em KaTeX_Math"),
  ]);
  const timeout = new Promise((resolve) => setTimeout(resolve, FONT_LOAD_TIMEOUT_MS));
  return Promise.race([fontPromises, timeout]);
}

function waitForKatexScript(head) {
  if (window.katex?.renderToString) {
    return Promise.resolve(window.katex);
  }
  const existingScript = head.querySelector('script[data-sw-katex="js"]');
  if (existingScript) {
    return new Promise((resolve, reject) => {
      if (window.katex?.renderToString) {
        resolve(window.katex);
        return;
      }
      existingScript.addEventListener("load", () => resolve(window.katex), { once: true });
      existingScript.addEventListener(
        "error",
        () => reject(new Error("Failed to load vendored KaTeX script")),
        { once: true }
      );
    });
  }

  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "vendor/katex/katex.min.js";
    script.async = true;
    script.dataset.swKatex = "js";
    script.addEventListener("load", () => resolve(window.katex), { once: true });
    script.addEventListener(
      "error",
      () => reject(new Error("Failed to load vendored KaTeX script")),
      { once: true }
    );
    head.appendChild(script);
  });
}

/**
 * Lazily injects vendored KaTeX CSS & JS once on the first math expression,
 * waiting for both stylesheet and font readiness (with a 350ms fallback).
 */
export function ensureKatexLoaded() {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return Promise.resolve(null);
  }
  if (window.katex?.renderToString && katexAssetsReady) {
    return Promise.resolve(window.katex);
  }
  if (katexLoadPromise) {
    return katexLoadPromise;
  }

  katexLoadPromise = (async () => {
    const head = document.head || document.documentElement;
    try {
      const [katex] = await Promise.all([waitForKatexScript(head), waitForStylesheet(head)]);
      await waitForKatexFonts();
      katexAssetsReady = Boolean(katex?.renderToString || window.katex?.renderToString);
      return katex || window.katex || null;
    } catch (err) {
      katexLoadPromise = null;
      katexAssetsReady = false;
      throw err;
    }
  })();

  return katexLoadPromise;
}

/**
 * Renders a LaTeX expression to HTML using vendored KaTeX, falling back
 * cleanly to `.sw-math-error` on syntax errors or when KaTeX is not loaded.
 */
export function renderMathToHtml(latex, displayMode = false) {
  const raw = String(latex || "");
  if (!raw.trim()) return "";
  if (!isKatexReady()) {
    return `<code class="sw-math-fallback">${escapeAttrAndHtml(raw)}</code>`;
  }
  const key = `${displayMode ? "1" : "0"}\0${raw}`;
  const cached = mathHtmlCache.get(key);
  if (cached !== undefined) {
    mathHtmlCache.delete(key);
    mathHtmlCache.set(key, cached);
    return cached;
  }
  try {
    const html = window.katex.renderToString(raw, {
      displayMode: Boolean(displayMode),
      throwOnError: true,
      strict: "ignore",
      output: "html",
    });
    rememberMathHtml(key, html);
    return html;
  } catch (err) {
    const msg = err?.message ? String(err.message) : "Invalid LaTeX";
    return `<span class="sw-math-error" title="${escapeAttrAndHtml(msg)}">${escapeAttrAndHtml(raw)}</span>`;
  }
}

function hydrateSingleMathElement(el) {
  if (!el || !el.isConnected || el.dataset.mathRendered === "1") return;
  const latex = el.dataset.latex || "";
  const displayMode = el.dataset.display === "1";
  const renderSlot =
    el.querySelector(".sw-inline-math-render, .sw-math-render") || el;
  renderSlot.innerHTML = renderMathToHtml(latex, displayMode);
  el.dataset.mathRendered = "1";
  el.classList.add("is-katex-ready");
}

function clearOwnerScheduledHydration(ownerState) {
  if (!ownerState) return;
  if (ownerState.observer) {
    ownerState.observer.disconnect();
    ownerState.observer = null;
  }
  if (ownerState.frameHandle !== null) {
    if (typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(ownerState.frameHandle);
    } else {
      clearTimeout(ownerState.frameHandle);
    }
    ownerState.frameHandle = null;
  }
  if (ownerState.idleHandle !== null) {
    if (!ownerState.idleIsTimeout && typeof cancelIdleCallback === "function") {
      cancelIdleCallback(ownerState.idleHandle);
    } else {
      clearTimeout(ownerState.idleHandle);
    }
    ownerState.idleHandle = null;
    ownerState.idleIsTimeout = false;
  }
  ownerState.priorityQueue.length = 0;
  ownerState.deferredQueue.length = 0;
  ownerState.queued.clear();
  ownerState.observed.clear();
}

function getOrCreateOwnerState(ownerKey, scrollRoot) {
  let state = ownerStates.get(ownerKey);
  if (!state) {
    state = {
      gen: 1,
      scrollRoot: scrollRoot || null,
      observer: null,
      frameHandle: null,
      idleHandle: null,
      idleIsTimeout: false,
      priorityQueue: [],
      deferredQueue: [],
      queued: new Set(),
      observed: new Set(),
    };
    ownerStates.set(ownerKey, state);
  } else if (scrollRoot !== undefined && state.scrollRoot !== scrollRoot) {
    state.scrollRoot = scrollRoot || null;
  }
  return state;
}

export function cancelMathHydration(owner = null) {
  if (owner === null) {
    cancelMathCacheWarmup();
    for (const [key, state] of ownerStates.entries()) {
      state.gen += 1;
      clearOwnerScheduledHydration(state);
      ownerStates.delete(key);
    }
    return;
  }
  const state = ownerStates.get(owner);
  if (state) {
    state.gen += 1;
    clearOwnerScheduledHydration(state);
    ownerStates.delete(owner);
  }
}

/**
 * Upgrades `[data-latex]` placeholders inside `container` using lazy-loaded KaTeX.
 * Hydration is scoped by `owner` (defaulting to `container`) so concurrent owners
 * such as editor chunks and AI chat bubbles never cancel one another.
 */
export async function hydrateMathElements(container, { scrollRoot, owner = null } = {}) {
  if (!container || typeof container.querySelectorAll !== "function") return;
  const targets = Array.from(container.querySelectorAll("[data-latex]")).filter(
    (el) => el.dataset.mathRendered !== "1"
  );
  if (targets.length === 0) return;

  const ownerKey = owner || container;
  const ownerState = getOrCreateOwnerState(ownerKey, scrollRoot);
  const gen = ownerState.gen;

  try {
    await ensureKatexLoaded();
  } catch {
    return;
  }
  if (gen !== ownerState.gen) return;

  const scheduleFrame = (fn) =>
    typeof requestAnimationFrame === "function"
      ? requestAnimationFrame(fn)
      : setTimeout(fn, 0);

  const scheduleIdle = (fn) => {
    if (typeof requestIdleCallback === "function") {
      ownerState.idleIsTimeout = false;
      return requestIdleCallback(fn, { timeout: 120 });
    }
    ownerState.idleIsTimeout = true;
    return setTimeout(fn, 16);
  };

  const nowMs = () =>
    typeof performance !== "undefined" && typeof performance.now === "function"
      ? performance.now()
      : Date.now();

  const maybeFinishOwner = () => {
    if (ownerState.priorityQueue.length === 0 && ownerState.deferredQueue.length === 0) {
      if (ownerState.observer) {
        ownerState.observer.disconnect();
        ownerState.observer = null;
      }
      ownerState.queued.clear();
      ownerState.observed.clear();
      if (ownerStates.get(ownerKey) === ownerState) {
        ownerStates.delete(ownerKey);
      }
    }
  };

  const drainPriority = () => {
    ownerState.frameHandle = null;
    if (gen !== ownerState.gen) return;
    const start = nowMs();
    while (ownerState.priorityQueue.length > 0) {
      const el = ownerState.priorityQueue.shift();
      ownerState.queued.delete(el);
      hydrateSingleMathElement(el);
      if (nowMs() - start >= VISIBLE_FRAME_BUDGET_MS && ownerState.priorityQueue.length > 0) {
        ownerState.frameHandle = scheduleFrame(drainPriority);
        return;
      }
    }
    if (ownerState.deferredQueue.length > 0 && ownerState.idleHandle === null) {
      ownerState.idleHandle = scheduleIdle(drainDeferred);
    } else {
      maybeFinishOwner();
    }
  };

  const drainDeferred = () => {
    ownerState.idleHandle = null;
    ownerState.idleIsTimeout = false;
    if (gen !== ownerState.gen) return;
    const start = nowMs();
    while (ownerState.deferredQueue.length > 0) {
      const el = ownerState.deferredQueue.shift();
      ownerState.observed.delete(el);
      if (!el.isConnected || el.dataset.mathRendered === "1") continue;
      if (ownerState.observer) ownerState.observer.unobserve(el);
      hydrateSingleMathElement(el);
      if (nowMs() - start >= IDLE_FRAME_BUDGET_MS && ownerState.deferredQueue.length > 0) {
        ownerState.idleHandle = scheduleIdle(drainDeferred);
        return;
      }
    }
    maybeFinishOwner();
  };

  if (typeof IntersectionObserver === "function") {
    if (!ownerState.observer) {
      ownerState.observer = new IntersectionObserver(
        (entries) => {
          if (gen !== ownerState.gen) return;
          for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            const el = entry.target;
            if (ownerState.observer) ownerState.observer.unobserve(el);
            ownerState.observed.delete(el);
            if (el.dataset.mathRendered !== "1" && !ownerState.queued.has(el)) {
              ownerState.queued.add(el);
              ownerState.priorityQueue.push(el);
            }
          }
          if (ownerState.priorityQueue.length > 0 && ownerState.frameHandle === null) {
            ownerState.frameHandle = scheduleFrame(drainPriority);
          }
        },
        { root: ownerState.scrollRoot || null, rootMargin: "600px 0px" }
      );
    }
    for (const el of targets) {
      if (!el.isConnected || el.dataset.mathRendered === "1") continue;
      if (!ownerState.observed.has(el) && !ownerState.queued.has(el)) {
        ownerState.observed.add(el);
        ownerState.deferredQueue.push(el);
        ownerState.observer.observe(el);
      }
    }
    if (ownerState.deferredQueue.length > 0 && ownerState.idleHandle === null) {
      ownerState.idleHandle = scheduleIdle(drainDeferred);
    }
  } else {
    for (const el of targets) {
      if (el.isConnected && el.dataset.mathRendered !== "1" && !ownerState.queued.has(el)) {
        ownerState.queued.add(el);
        ownerState.priorityQueue.push(el);
      }
    }
    if (ownerState.priorityQueue.length > 0 && ownerState.frameHandle === null) {
      ownerState.frameHandle = scheduleFrame(drainPriority);
    }
  }
}

/**
 * Finds the closing `$` index for inline math starting at `startIdx`
 * following Pandoc / Obsidian currency-safety rules:
 * - Opening `$` is not preceded by `\` and not followed by `$`
 * - Char immediately after opening `$` is not space/tab/newline
 * - Closing `$` is not preceded by space/tab/`\` and not followed by `[0-9]` or `$`
 * - Content is single-line and non-empty
 */
export function findInlineMathEnd(text, startIdx) {
  const src = String(text || "");
  if (startIdx < 0 || startIdx >= src.length || src[startIdx] !== "$") return -1;
  if (startIdx > 0 && src[startIdx - 1] === "\\") return -1;
  const afterOpen = src[startIdx + 1];
  if (!afterOpen || afterOpen === "$" || afterOpen === " " || afterOpen === "\t" || afterOpen === "\n") {
    return -1;
  }

  let i = startIdx + 1;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "\n") return -1;
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "$") {
      if (src[i + 1] === "$") return -1;
      const prev = src[i - 1];
      const next = src[i + 1];
      if (prev !== " " && prev !== "\t" && prev !== "\\" && !(next && next >= "0" && next <= "9")) {
        if (i > startIdx + 1) {
          return i;
        }
      }
      return -1;
    }
    i += 1;
  }
  return -1;
}

export const LATEX_COMMANDS = [
  // Fractions & Roots
  { cmd: "\\frac", insert: "\\frac{}{}", preview: "\\frac{a}{b}", hint: "Fraction" },
  { cmd: "\\dfrac", insert: "\\dfrac{}{}", preview: "\\dfrac{a}{b}", hint: "Display fraction" },
  { cmd: "\\tfrac", insert: "\\tfrac{}{}", preview: "\\tfrac{a}{b}", hint: "Text fraction" },
  { cmd: "\\binom", insert: "\\binom{}{}", preview: "\\binom{n}{k}", hint: "Binomial coefficient" },
  { cmd: "\\sqrt", insert: "\\sqrt{}", preview: "\\sqrt{x}", hint: "Square root" },
  { cmd: "\\sqrt[n]", insert: "\\sqrt[]{}", preview: "\\sqrt[n]{x}", hint: "Nth root" },

  // Calculus & Big Operators
  { cmd: "\\sum", insert: "\\sum_{}^{}", preview: "\\sum_{i=1}^{n}", hint: "Summation" },
  { cmd: "\\prod", insert: "\\prod_{}^{}", preview: "\\prod_{i=1}^{n}", hint: "Product" },
  { cmd: "\\int", insert: "\\int_{}^{}", preview: "\\int_{a}^{b}", hint: "Integral" },
  { cmd: "\\iint", insert: "\\iint", preview: "\\iint", hint: "Double integral" },
  { cmd: "\\oint", insert: "\\oint", preview: "\\oint", hint: "Contour integral" },
  { cmd: "\\lim", insert: "\\lim_{}", preview: "\\lim_{x \\to \\infty}", hint: "Limit" },
  { cmd: "\\sup", insert: "\\sup", preview: "\\sup", hint: "Supremum" },
  { cmd: "\\inf", insert: "\\inf", preview: "\\inf", hint: "Infimum" },
  { cmd: "\\partial", insert: "\\partial", preview: "\\partial", hint: "Partial derivative" },
  { cmd: "\\nabla", insert: "\\nabla", preview: "\\nabla", hint: "Nabla / gradient" },
  { cmd: "\\infty", insert: "\\infty", preview: "\\infty", hint: "Infinity" },
  { cmd: "\\to", insert: "\\to", preview: "\\to", hint: "Right arrow" },
  { cmd: "\\mapsto", insert: "\\mapsto", preview: "\\mapsto", hint: "Maps to" },

  // Logic & Sets
  { cmd: "\\forall", insert: "\\forall", preview: "\\forall", hint: "For all" },
  { cmd: "\\exists", insert: "\\exists", preview: "\\exists", hint: "There exists" },
  { cmd: "\\nexists", insert: "\\nexists", preview: "\\nexists", hint: "Does not exist" },
  { cmd: "\\in", insert: "\\in", preview: "\\in", hint: "Element of" },
  { cmd: "\\notin", insert: "\\notin", preview: "\\notin", hint: "Not element of" },
  { cmd: "\\subset", insert: "\\subset", preview: "\\subset", hint: "Proper subset" },
  { cmd: "\\subseteq", insert: "\\subseteq", preview: "\\subseteq", hint: "Subset or equal" },
  { cmd: "\\cup", insert: "\\cup", preview: "\\cup", hint: "Union" },
  { cmd: "\\cap", insert: "\\cap", preview: "\\cap", hint: "Intersection" },
  { cmd: "\\setminus", insert: "\\setminus", preview: "\\setminus", hint: "Set difference" },
  { cmd: "\\emptyset", insert: "\\emptyset", preview: "\\emptyset", hint: "Empty set" },
  { cmd: "\\Rightarrow", insert: "\\Rightarrow", preview: "\\Rightarrow", hint: "Implies" },
  { cmd: "\\Leftarrow", insert: "\\Leftarrow", preview: "\\Leftarrow", hint: "Implied by" },
  { cmd: "\\iff", insert: "\\iff", preview: "\\iff", hint: "If and only if" },
  { cmd: "\\land", insert: "\\land", preview: "\\land", hint: "Logical AND" },
  { cmd: "\\lor", insert: "\\lor", preview: "\\lor", hint: "Logical OR" },
  { cmd: "\\neg", insert: "\\neg", preview: "\\neg", hint: "Logical NOT" },

  // Fonts, Text & Accents
  { cmd: "\\mathbb", insert: "\\mathbb{}", preview: "\\mathbb{R}", hint: "Blackboard bold" },
  { cmd: "\\mathbf", insert: "\\mathbf{}", preview: "\\mathbf{x}", hint: "Bold math" },
  { cmd: "\\mathcal", insert: "\\mathcal{}", preview: "\\mathcal{L}", hint: "Calligraphic" },
  { cmd: "\\mathrm", insert: "\\mathrm{}", preview: "\\mathrm{d}x", hint: "Roman upright" },
  { cmd: "\\text", insert: "\\text{}", preview: "\\text{abc}", hint: "Text in math" },
  { cmd: "\\operatorname", insert: "\\operatorname{}", preview: "\\operatorname{softmax}", hint: "Operator name" },
  { cmd: "\\hat", insert: "\\hat{}", preview: "\\hat{x}", hint: "Hat accent" },
  { cmd: "\\bar", insert: "\\bar{}", preview: "\\bar{x}", hint: "Bar accent" },
  { cmd: "\\vec", insert: "\\vec{}", preview: "\\vec{v}", hint: "Vector arrow" },
  { cmd: "\\tilde", insert: "\\tilde{}", preview: "\\tilde{x}", hint: "Tilde accent" },
  { cmd: "\\overline", insert: "\\overline{}", preview: "\\overline{AB}", hint: "Overline" },

  // Matrices & Environments
  {
    cmd: "\\begin{pmatrix}",
    insert: "\\begin{pmatrix}\n\n\\end{pmatrix}",
    preview: "\\begin{pmatrix}a & b \\\\ c & d\\end{pmatrix}",
    hint: "Parenthesized matrix",
  },
  {
    cmd: "\\begin{bmatrix}",
    insert: "\\begin{bmatrix}\n\n\\end{bmatrix}",
    preview: "\\begin{bmatrix}a & b \\\\ c & d\\end{bmatrix}",
    hint: "Bracketed matrix",
  },
  {
    cmd: "\\begin{cases}",
    insert: "\\begin{cases}\n\n\\end{cases}",
    preview: "\\begin{cases}x & x>0 \\\\ 0 & x\\le 0\\end{cases}",
    hint: "Piecewise cases",
  },
  {
    cmd: "\\begin{aligned}",
    insert: "\\begin{aligned}\n\n\\end{aligned}",
    preview: "\\begin{aligned}a &= b \\\\ c &= d\\end{aligned}",
    hint: "Aligned equations",
  },

  // Relations & Binary Operators
  { cmd: "\\le", insert: "\\le", preview: "\\le", hint: "Less than or equal" },
  { cmd: "\\ge", insert: "\\ge", preview: "\\ge", hint: "Greater than or equal" },
  { cmd: "\\neq", insert: "\\neq", preview: "\\neq", hint: "Not equal" },
  { cmd: "\\approx", insert: "\\approx", preview: "\\approx", hint: "Approximately" },
  { cmd: "\\equiv", insert: "\\equiv", preview: "\\equiv", hint: "Identical / congruent" },
  { cmd: "\\sim", insert: "\\sim", preview: "\\sim", hint: "Similar / distributed" },
  { cmd: "\\propto", insert: "\\propto", preview: "\\propto", hint: "Proportional to" },
  { cmd: "\\cdot", insert: "\\cdot", preview: "\\cdot", hint: "Dot product" },
  { cmd: "\\times", insert: "\\times", preview: "\\times", hint: "Cross / times" },
  { cmd: "\\pm", insert: "\\pm", preview: "\\pm", hint: "Plus-minus" },
  { cmd: "\\cdots", insert: "\\cdots", preview: "\\cdots", hint: "Centered dots" },
  { cmd: "\\ldots", insert: "\\ldots", preview: "\\ldots", hint: "Baseline dots" },

  // Greek Letters
  { cmd: "\\alpha", insert: "\\alpha", preview: "\\alpha", hint: "Greek alpha" },
  { cmd: "\\beta", insert: "\\beta", preview: "\\beta", hint: "Greek beta" },
  { cmd: "\\gamma", insert: "\\gamma", preview: "\\gamma", hint: "Greek gamma" },
  { cmd: "\\delta", insert: "\\delta", preview: "\\delta", hint: "Greek delta" },
  { cmd: "\\epsilon", insert: "\\epsilon", preview: "\\epsilon", hint: "Greek epsilon" },
  { cmd: "\\varepsilon", insert: "\\varepsilon", preview: "\\varepsilon", hint: "Greek varepsilon" },
  { cmd: "\\zeta", insert: "\\zeta", preview: "\\zeta", hint: "Greek zeta" },
  { cmd: "\\eta", insert: "\\eta", preview: "\\eta", hint: "Greek eta" },
  { cmd: "\\theta", insert: "\\theta", preview: "\\theta", hint: "Greek theta" },
  { cmd: "\\iota", insert: "\\iota", preview: "\\iota", hint: "Greek iota" },
  { cmd: "\\kappa", insert: "\\kappa", preview: "\\kappa", hint: "Greek kappa" },
  { cmd: "\\lambda", insert: "\\lambda", preview: "\\lambda", hint: "Greek lambda" },
  { cmd: "\\mu", insert: "\\mu", preview: "\\mu", hint: "Greek mu" },
  { cmd: "\\nu", insert: "\\nu", preview: "\\nu", hint: "Greek nu" },
  { cmd: "\\xi", insert: "\\xi", preview: "\\xi", hint: "Greek xi" },
  { cmd: "\\pi", insert: "\\pi", preview: "\\pi", hint: "Greek pi" },
  { cmd: "\\rho", insert: "\\rho", preview: "\\rho", hint: "Greek rho" },
  { cmd: "\\sigma", insert: "\\sigma", preview: "\\sigma", hint: "Greek sigma" },
  { cmd: "\\tau", insert: "\\tau", preview: "\\tau", hint: "Greek tau" },
  { cmd: "\\phi", insert: "\\phi", preview: "\\phi", hint: "Greek phi" },
  { cmd: "\\varphi", insert: "\\varphi", preview: "\\varphi", hint: "Greek varphi" },
  { cmd: "\\chi", insert: "\\chi", preview: "\\chi", hint: "Greek chi" },
  { cmd: "\\psi", insert: "\\psi", preview: "\\psi", hint: "Greek psi" },
  { cmd: "\\omega", insert: "\\omega", preview: "\\omega", hint: "Greek omega" },
  { cmd: "\\Gamma", insert: "\\Gamma", preview: "\\Gamma", hint: "Capital Gamma" },
  { cmd: "\\Delta", insert: "\\Delta", preview: "\\Delta", hint: "Capital Delta" },
  { cmd: "\\Theta", insert: "\\Theta", preview: "\\Theta", hint: "Capital Theta" },
  { cmd: "\\Lambda", insert: "\\Lambda", preview: "\\Lambda", hint: "Capital Lambda" },
  { cmd: "\\Sigma", insert: "\\Sigma", preview: "\\Sigma", hint: "Capital Sigma" },
  { cmd: "\\Phi", insert: "\\Phi", preview: "\\Phi", hint: "Capital Phi" },
  { cmd: "\\Omega", insert: "\\Omega", preview: "\\Omega", hint: "Capital Omega" },
];

/**
 * Extracts a trailing `\` LaTeX command prefix immediately before `caretPos`.
 * Returns `{ start, end, query }` or `null`.
 */
export function extractLatexCommandPrefix(text, caretPos) {
  const src = String(text || "");
  const pos = Math.max(0, Math.min(src.length, Number(caretPos) || 0));
  const before = src.slice(0, pos);
  const match = before.match(/(\\begin\{[a-zA-Z]*|\\[a-zA-Z]*)$/);
  if (!match) return null;

  const start = pos - match[1].length;
  let backslashesBefore = 0;
  for (let i = start - 1; i >= 0 && src[i] === "\\"; i -= 1) {
    backslashesBefore += 1;
  }
  if (backslashesBefore % 2 === 1) {
    return null;
  }

  return {
    start,
    end: pos,
    prefix: match[1],
    query: match[1].slice(1),
  };
}

/**
 * Filters `LATEX_COMMANDS` by typed prefix (e.g. `fr` or `\fr`).
 */
export function filterLatexCommands(prefix, limit = 12) {
  const clean = String(prefix || "").replace(/^\\+/, "").toLowerCase();
  if (!clean) {
    return LATEX_COMMANDS.slice(0, limit);
  }
  const starts = [];
  const contains = [];
  for (const item of LATEX_COMMANDS) {
    const bare = item.cmd.slice(1).toLowerCase();
    if (bare.startsWith(clean)) {
      starts.push(item);
    } else if (bare.includes(clean) || item.hint.toLowerCase().includes(clean)) {
      contains.push(item);
    }
  }
  return starts.concat(contains).slice(0, limit);
}

/**
 * Applies a selected LaTeX command completion and returns `{ value, caretPos }`
 * positioned inside the first `{}` or `[]` placeholder (or after `insert`).
 */
export function applyLatexCompletion(text, caretPos, command) {
  const src = String(text || "");
  const pos = Math.max(0, Math.min(src.length, Number(caretPos) || 0));
  const found = extractLatexCommandPrefix(src, pos);
  const start = found ? found.start : pos;
  let end = found ? found.end : pos;
  const insertion = String(command?.insert || command?.cmd || "");
  if (found?.prefix?.startsWith("\\begin{") && insertion.startsWith("\\begin{") && src[end] === "}") {
    end += 1;
  }

  const nextValue = src.slice(0, start) + insertion + src.slice(end);

  let relCaret = insertion.length;
  const envNewline = insertion.indexOf("\n\n");
  const bracePlaceholder = insertion.indexOf("{}");
  const bracketPlaceholder = insertion.indexOf("[]");
  if (envNewline !== -1) {
    relCaret = envNewline + 1;
  } else if (bracketPlaceholder !== -1 && (bracePlaceholder === -1 || bracketPlaceholder < bracePlaceholder)) {
    relCaret = bracketPlaceholder + 1;
  } else if (bracePlaceholder !== -1) {
    relCaret = bracePlaceholder + 1;
  }

  return {
    value: nextValue,
    caretPos: start + relCaret,
  };
}

/**
 * Finds the next empty `{}` (or `{` after `}{`) placeholder forward of `caretPos`
 * so `Tab` jumps cleanly between LaTeX arguments.
 */
export function findNextLatexPlaceholder(text, caretPos) {
  const src = String(text || "");
  const pos = Math.max(0, Math.min(src.length, Number(caretPos) || 0));

  const emptyBrace = src.indexOf("{}", pos);
  const nextGroup = src.indexOf("}{", pos);
  if (emptyBrace !== -1 && (nextGroup === -1 || emptyBrace <= nextGroup)) {
    return emptyBrace + 1;
  }
  if (nextGroup !== -1) {
    return nextGroup + 2;
  }
  return -1;
}

const MATH_OPEN_PAIRS = {
  "{": "}",
  "(": ")",
  "[": "]",
};
const MATH_CLOSERS = new Set(["}", ")", "]"]);

/**
 * Smart pair auto-close, selection wrapping, and closing-delimiter skip-over
 * for math inputs. Returns `{ value, selStart, selEnd }` or `null`.
 */
export function handleMathSmartPairInput(text, selStart, selEnd, typedChar) {
  const src = String(text || "");
  const start = Math.max(0, Math.min(src.length, Number(selStart) || 0));
  const end = Math.max(start, Math.min(src.length, Number(selEnd) || 0));

  if (start === end && MATH_CLOSERS.has(typedChar) && src[start] === typedChar) {
    return {
      value: src,
      selStart: start + 1,
      selEnd: start + 1,
    };
  }

  const closer = MATH_OPEN_PAIRS[typedChar];
  if (!closer) return null;

  // Do not auto-pair escaped braces/brackets like `\{` or `\[`
  if (start === end && start > 0 && src[start - 1] === "\\") {
    return null;
  }

  const selected = src.slice(start, end);
  const value = src.slice(0, start) + typedChar + selected + closer + src.slice(end);
  return {
    value,
    selStart: start + 1,
    selEnd: end + 1,
  };
}

/**
 * Removes both delimiters when Backspace is pressed inside an empty `{}`, `()`, or `[]`.
 * Returns `{ value, caretPos }` or `null`.
 */
export function handleMathSmartBackspace(text, selStart, selEnd) {
  const src = String(text || "");
  const start = Math.max(0, Math.min(src.length, Number(selStart) || 0));
  const end = Math.max(start, Math.min(src.length, Number(selEnd) || 0));
  if (start !== end || start <= 0 || start >= src.length) return null;

  const open = src[start - 1];
  const close = src[start];
  if (MATH_OPEN_PAIRS[open] !== close) return null;

  return {
    value: src.slice(0, start - 1) + src.slice(start + 1),
    caretPos: start - 1,
  };
}

let sharedAutocompleteEl = null;

function ensureAutocompletePopover() {
  if (typeof document === "undefined") return null;
  if (sharedAutocompleteEl && sharedAutocompleteEl.isConnected) {
    return sharedAutocompleteEl;
  }
  const el = document.createElement("div");
  el.className = "popover math-ac-popover";
  el.hidden = true;
  el.setAttribute("role", "listbox");
  el.setAttribute("aria-label", "LaTeX commands");
  document.body.appendChild(el);
  sharedAutocompleteEl = el;
  return el;
}

/**
 * Attaches built-in `\` LaTeX command autocomplete (with live KaTeX previews),
 * `Tab` placeholder jumps, and smart `{}`/`()`/`[]` pair editing to a math input.
 */
export function attachMathInputEnhancements(inputEl, { onValueChange = null } = {}) {
  if (!inputEl || inputEl.dataset.swMathEnhanced === "1") return () => {};
  inputEl.dataset.swMathEnhanced = "1";

  const state = {
    open: false,
    items: [],
    selectedIdx: 0,
  };

  const closeMenu = () => {
    state.open = false;
    state.items = [];
    state.selectedIdx = 0;
    const pop = sharedAutocompleteEl;
    if (pop && pop.dataset.ownerId === inputEl.dataset.swMathId) {
      pop.hidden = true;
      pop.innerHTML = "";
    }
  };

  const mathId = `m-${Math.random().toString(36).slice(2, 9)}`;
  inputEl.dataset.swMathId = mathId;

  const commitItem = (idx) => {
    const cmd = state.items[idx];
    if (!cmd) return false;
    const caret = inputEl.selectionStart ?? inputEl.value.length;
    const res = applyLatexCompletion(inputEl.value, caret, cmd);
    inputEl.value = res.value;
    inputEl.setSelectionRange(res.caretPos, res.caretPos);
    closeMenu();
    onValueChange?.(res.value);
    return true;
  };

  const renderMenu = () => {
    const pop = ensureAutocompletePopover();
    if (!pop || !state.items.length) {
      closeMenu();
      return;
    }

    const ready = isKatexReady();
    if (!ready) {
      ensureKatexLoaded()
        .then(() => {
          if (state.open && document.activeElement === inputEl) {
            renderMenu();
          }
        })
        .catch(() => {});
    }

    pop.dataset.ownerId = mathId;
    pop.innerHTML = state.items
      .map((item, idx) => {
        const previewHtml = ready
          ? renderMathToHtml(item.preview, false)
          : `<code>${escapeAttrAndHtml(item.cmd)}</code>`;
        return `
          <button type="button" class="popover-item math-ac-item${idx === state.selectedIdx ? " selected" : ""}" data-ac-idx="${idx}" role="option" aria-selected="${idx === state.selectedIdx ? "true" : "false"}">
            <span class="math-ac-preview">${previewHtml}</span>
            <span class="math-ac-meta">
              <span class="math-ac-cmd">${escapeAttrAndHtml(item.cmd)}</span>
              <span class="math-ac-hint">${escapeAttrAndHtml(item.hint)}</span>
            </span>
          </button>
        `;
      })
      .join("");

    pop.hidden = false;
    const rect = inputEl.getBoundingClientRect();
    const popRect = pop.getBoundingClientRect();
    const left = Math.min(window.innerWidth - popRect.width - 8, Math.max(8, rect.left));
    let top = rect.bottom + 4;
    if (top + popRect.height > window.innerHeight - 8 && rect.top - popRect.height - 4 > 8) {
      top = rect.top - popRect.height - 4;
    }
    pop.style.left = `${left}px`;
    pop.style.top = `${Math.max(8, top)}px`;

    pop.querySelectorAll(".math-ac-item").forEach((btn) => {
      btn.addEventListener("mousedown", (e) => {
        e.preventDefault();
        commitItem(Number(btn.dataset.acIdx));
        inputEl.focus();
      });
    });
  };

  const refreshAutocomplete = () => {
    const caret = inputEl.selectionStart ?? inputEl.value.length;
    const found = extractLatexCommandPrefix(inputEl.value, caret);
    if (!found) {
      closeMenu();
      return;
    }
    const matches = filterLatexCommands(found.query, 10);
    if (!matches.length) {
      closeMenu();
      return;
    }
    state.open = true;
    state.items = matches;
    state.selectedIdx = Math.min(state.selectedIdx, matches.length - 1);
    renderMenu();
  };

  const onInput = () => {
    refreshAutocomplete();
    onValueChange?.(inputEl.value);
  };

  const onKeyDown = (e) => {
    if (state.open && state.items.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        state.selectedIdx = (state.selectedIdx + 1) % state.items.length;
        renderMenu();
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        state.selectedIdx = (state.selectedIdx - 1 + state.items.length) % state.items.length;
        renderMenu();
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        e.stopPropagation();
        commitItem(state.selectedIdx);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeMenu();
        return;
      }
    }

    if (e.key === "Tab" && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const caret = inputEl.selectionStart ?? 0;
      const nextPos = findNextLatexPlaceholder(inputEl.value, caret);
      if (nextPos !== -1) {
        e.preventDefault();
        inputEl.setSelectionRange(nextPos, nextPos);
        return;
      }
    }

    if (e.key === "Backspace" && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const s = inputEl.selectionStart ?? 0;
      const en = inputEl.selectionEnd ?? s;
      const res = handleMathSmartBackspace(inputEl.value, s, en);
      if (res) {
        e.preventDefault();
        inputEl.value = res.value;
        inputEl.setSelectionRange(res.caretPos, res.caretPos);
        refreshAutocomplete();
        onValueChange?.(res.value);
        return;
      }
    }

    if (!e.ctrlKey && !e.metaKey && !e.altKey && e.key.length === 1) {
      const s = inputEl.selectionStart ?? 0;
      const en = inputEl.selectionEnd ?? s;
      const res = handleMathSmartPairInput(inputEl.value, s, en, e.key);
      if (res) {
        e.preventDefault();
        inputEl.value = res.value;
        inputEl.setSelectionRange(res.selStart, res.selEnd);
        refreshAutocomplete();
        onValueChange?.(res.value);
      }
    }
  };

  const onBlur = () => {
    setTimeout(() => {
      if (document.activeElement !== inputEl) {
        closeMenu();
      }
    }, 80);
  };

  inputEl.addEventListener("input", onInput);
  inputEl.addEventListener("keydown", onKeyDown);
  inputEl.addEventListener("blur", onBlur);

  return () => {
    closeMenu();
    inputEl.removeEventListener("input", onInput);
    inputEl.removeEventListener("keydown", onKeyDown);
    inputEl.removeEventListener("blur", onBlur);
    delete inputEl.dataset.swMathEnhanced;
  };
}
