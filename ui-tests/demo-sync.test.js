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
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { checkDemoSync, extractInvokedCommands } from "../scripts/check-demo-sync.mjs";

test("F22: checkDemoSync passes on the synced repository", () => {
  const res = checkDemoSync();
  assert.equal(res.ok, true, res.errors.join("\n"));
  assert.ok(res.commandCount >= 70);
});

test("F22: checkDemoSync fails on a missing shim command", () => {
  const res = checkDemoSync(undefined, { extraCommands: ["nonexistent_fake_cmd"] });
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => e.includes("nonexistent_fake_cmd")));
});

test("F22: checkDemoSync fails on an unsynced UI file", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sw-demo-sync-"));
  try {
    fs.mkdirSync(path.join(tmp, "core-engine"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "ui"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "docs", "demo"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "core-engine", "Cargo.toml"), '[package]\nversion = "1.7.0"\n');
    fs.writeFileSync(path.join(tmp, "ui", "index.html"), "<title>Skillweaver</title><script type=\"module\" src=\"app.js\"></script>");
    fs.writeFileSync(path.join(tmp, "ui", "app.js"), "console.log('new');\n");
    fs.writeFileSync(path.join(tmp, "docs", "demo", "index.html"), "<html>wrapper</html>");
    fs.writeFileSync(path.join(tmp, "docs", "demo", "app.html"), "<title>Skillweaver - Interactive Web Demo</title><script src=\"./demo-shim.js\"></script>\n  <script type=\"module\" src=\"app.js\"></script>");
    fs.writeFileSync(path.join(tmp, "docs", "demo", "app.js"), "console.log('old');\n");
    fs.writeFileSync(path.join(tmp, "docs", "demo", "demo-shim.js"), 'var APP_VERSION = "1.7.0";\n');

    const res = checkDemoSync(tmp);
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.includes("Out of sync: ui/app.js")));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("P2: extractInvokedCommands detects double-quoted, single-quoted, and backtick commands", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sw-demo-quotes-"));
  try {
    fs.mkdirSync(path.join(tmp, "ui"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, "ui", "sample.js"),
      [
        'invoke("cmd_double", {});',
        "ctx.invoke('cmd_single', {});",
        "tauriInvoke(`cmd_backtick`);",
      ].join("\n")
    );
    const found = extractInvokedCommands(tmp);
    assert.deepEqual(found, ["cmd_backtick", "cmd_double", "cmd_single"]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
