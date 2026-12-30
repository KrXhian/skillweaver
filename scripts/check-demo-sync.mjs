// Copyright 2026 Frobbly Foundation
// Cross-platform CI check ensuring docs/demo/ matches ui/ (line-ending normalized),
// APP_VERSION matches core-engine/Cargo.toml, and every invoked Tauri command exists
// in docs/demo/demo-shim.js.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const defaultRepoRoot = path.resolve(__dirname, "..");

function normalizeEol(bufOrStr) {
  return String(bufOrStr).replace(/\r\n/g, "\n");
}

function isTextFile(relPath) {
  return /\.(html|css|js|mjs|json|svg|txt|md)$/i.test(relPath);
}

function walkFiles(dir, base = dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      walkFiles(full, base, out);
    } else if (ent.isFile()) {
      out.push(path.relative(base, full).replace(/\\/g, "/"));
    }
  }
  return out;
}

export function readCargoVersion(repoRoot) {
  const cargo = fs.readFileSync(path.join(repoRoot, "core-engine", "Cargo.toml"), "utf8");
  const m = cargo.match(/^version\s*=\s*"([^"]+)"/m);
  if (!m) throw new Error("Could not read version from core-engine/Cargo.toml");
  return m[1];
}

export function extractInvokedCommands(repoRoot) {
  const uiDir = path.join(repoRoot, "ui");
  const cmds = new Set();
  const re = /(?:tauriInvoke|\binvoke)\s*\(\s*(["'`])([a-z0-9_]+)\1/g;
  for (const rel of walkFiles(uiDir)) {
    if (!rel.endsWith(".js") || rel.includes("vendor/")) continue;
    const text = fs.readFileSync(path.join(uiDir, rel), "utf8");
    let m;
    while ((m = re.exec(text)) !== null) {
      cmds.add(m[2]);
    }
  }
  return Array.from(cmds).sort();
}

export function patchUiIndexForDemo(uiIndexHtml) {
  let html = normalizeEol(uiIndexHtml);
  html = html.replace(/<title>.*?<\/title>/, "<title>Skillweaver - Interactive Web Demo</title>");
  const scriptTag = '<script type="module" src="app.js"></script>';
  const shimTag = '<script src="./demo-shim.js"></script>';
  if (html.includes(scriptTag) && !html.includes("demo-shim.js")) {
    html = html.replace(scriptTag, `${shimTag}\n  ${scriptTag}`);
  }
  return html;
}

export function checkDemoSync(repoRoot = defaultRepoRoot, { extraCommands = [] } = {}) {
  const errors = [];
  const uiDir = path.join(repoRoot, "ui");
  const demoDir = path.join(repoRoot, "docs", "demo");
  const shimPath = path.join(demoDir, "demo-shim.js");

  if (!fs.existsSync(shimPath)) {
    return { ok: false, errors: ["docs/demo/demo-shim.js is missing"] };
  }

  const cargoVer = readCargoVersion(repoRoot);
  const shimText = fs.readFileSync(shimPath, "utf8");
  const verMatch = shimText.match(/var\s+APP_VERSION\s*=\s*"([^"]+)"/);
  if (!verMatch) {
    errors.push("docs/demo/demo-shim.js is missing var APP_VERSION");
  } else if (verMatch[1] !== cargoVer) {
    errors.push(`APP_VERSION mismatch: demo-shim.js has "${verMatch[1]}", Cargo.toml has "${cargoVer}"`);
  }

  const uiFiles = walkFiles(uiDir).filter((rel) => !rel.endsWith(".test.js"));
  const expectedDemo = new Set(["demo-shim.js", "index.html"]);

  for (const rel of uiFiles) {
    const demoRel = rel === "index.html" ? "app.html" : rel;
    expectedDemo.add(demoRel);
    const srcPath = path.join(uiDir, rel);
    const dstPath = path.join(demoDir, demoRel);
    if (!fs.existsSync(dstPath)) {
      errors.push(`Missing in docs/demo/: ${demoRel} (from ui/${rel})`);
      continue;
    }
    if (isTextFile(rel)) {
      let want = normalizeEol(fs.readFileSync(srcPath, "utf8"));
      if (rel === "index.html") {
        want = patchUiIndexForDemo(want);
      }
      const got = normalizeEol(fs.readFileSync(dstPath, "utf8"));
      if (want !== got) {
        errors.push(`Out of sync: ui/${rel} != docs/demo/${demoRel}`);
      }
    } else {
      const a = fs.readFileSync(srcPath);
      const b = fs.readFileSync(dstPath);
      if (!a.equals(b)) {
        errors.push(`Binary mismatch: ui/${rel} != docs/demo/${demoRel}`);
      }
    }
  }

  for (const rel of walkFiles(demoDir)) {
    if (!expectedDemo.has(rel)) {
      errors.push(`Stale extra file in docs/demo/: ${rel}`);
    }
  }

  const cmds = Array.from(new Set([...extractInvokedCommands(repoRoot), ...extraCommands])).sort();
  for (const cmd of cmds) {
    const re = new RegExp(`case\\s+["']${cmd}["']\\s*:`);
    if (!re.test(shimText)) {
      errors.push(`Command "${cmd}" invoked in ui/ is missing from docs/demo/demo-shim.js`);
    }
  }

  return { ok: errors.length === 0, errors, version: cargoVer, commandCount: cmds.length };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const res = checkDemoSync(defaultRepoRoot);
  if (!res.ok) {
    console.error("Demo sync check FAILED:");
    for (const err of res.errors) console.error("  - " + err);
    process.exit(1);
  }
  console.log(`Demo sync check OK (v${res.version}, ${res.commandCount} commands covered).`);
}
