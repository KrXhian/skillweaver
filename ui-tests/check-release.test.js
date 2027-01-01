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
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  PRODUCTION_UPDATE_ENDPOINT,
  checkRelease,
  readUpdaterConfig,
  validateLatestJson,
} from "../scripts/check-release.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const scriptPath = path.resolve(__dirname, "..", "scripts", "check-release.mjs");

function makeTempRepo({
  cargoVersion = "1.7.1",
  tauriVersion = "1.7.1",
  pubkey = "dW50cnVzdGVkIGNvbW1lbnQ=",
  endpoints = [PRODUCTION_UPDATE_ENDPOINT],
} = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sw-check-release-"));
  const coreDir = path.join(tmp, "core-engine");
  fs.mkdirSync(coreDir, { recursive: true });
  fs.writeFileSync(
    path.join(coreDir, "Cargo.toml"),
    `[package]\nname = "skillweaver"\nversion = "${cargoVersion}"\n\n[dependencies]\nserde = { version = "1" }\n`,
    "utf8"
  );
  fs.writeFileSync(
    path.join(coreDir, "tauri.conf.json"),
    JSON.stringify(
      {
        productName: "Skillweaver",
        version: tauriVersion,
        plugins: { updater: { pubkey, endpoints } },
      },
      null,
      2
    ),
    "utf8"
  );
  return tmp;
}

function makeValidLatestJson(overrides = {}) {
  return {
    version: "1.7.1",
    pub_date: "2026-12-31T12:00:00Z",
    platforms: {
      "windows-x86_64": {
        url: "https://github.com/KrXhian/skillweaver/releases/download/v1.7.1/Skillweaver_1.7.1_x64-setup.exe",
        signature: "dW50cnVzdGVkIGNvbW1lbnQ=",
      },
      "windows-aarch64": {
        url: "https://github.com/KrXhian/skillweaver/releases/download/v1.7.1/Skillweaver_1.7.1_arm64-setup.exe",
        signature: "dW50cnVzdGVkIGNvbW1lbnQ=",
      },
    },
    ...overrides,
  };
}

function runCli({ repoRoot, releaseTag = "", releaseRef = "", extraArgs = [] }) {
  const env = { ...process.env };
  delete env.RELEASE_TAG;
  delete env.RELEASE_REF;
  delete env.RELEASE_REPO_ROOT;
  if (repoRoot) env.RELEASE_REPO_ROOT = repoRoot;
  if (releaseTag !== undefined) env.RELEASE_TAG = releaseTag;
  if (releaseRef !== undefined) env.RELEASE_REF = releaseRef;
  return spawnSync(process.execPath, [scriptPath, ...extraArgs], {
    env,
    encoding: "utf8",
  });
}

test("checkRelease passes for a matching tag and valid updater config", () => {
  const tmp = makeTempRepo({ cargoVersion: "1.7.1", tauriVersion: "1.7.1" });
  try {
    const res = checkRelease(tmp, { tag: "v1.7.1" });
    assert.equal(res.ok, true, res.errors.join("\n"));
    assert.deepEqual(res.errors, []);
    assert.equal(res.cargoVersion, "1.7.1");
    assert.equal(res.tauriVersion, "1.7.1");
    assert.equal(res.tag, "v1.7.1");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("checkRelease passes for a matching full refs/tags ref", () => {
  const tmp = makeTempRepo({ cargoVersion: "1.7.1", tauriVersion: "1.7.1" });
  try {
    const res = checkRelease(tmp, { tag: "refs/tags/v1.7.1" });
    assert.equal(res.ok, true, res.errors.join("\n"));
    assert.equal(res.tag, "v1.7.1");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("checkRelease passes for a manual run with empty tag when versions match", () => {
  const tmp = makeTempRepo({ cargoVersion: "1.7.1", tauriVersion: "1.7.1" });
  try {
    const res = checkRelease(tmp, { tag: "" });
    assert.equal(res.ok, true, res.errors.join("\n"));
    assert.equal(res.tag, "");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("checkRelease fails with clear message for a wrong tag", () => {
  const tmp = makeTempRepo({ cargoVersion: "1.7.1", tauriVersion: "1.7.1" });
  try {
    const res = checkRelease(tmp, { tag: "v1.7.2" });
    assert.equal(res.ok, false);
    assert.ok(
      res.errors.some((e) => e.includes("v1.7.2") && e.includes("v1.7.1")),
      `Unexpected errors: ${res.errors.join("; ")}`
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("checkRelease fails with clear message when leading v is missing", () => {
  const tmp = makeTempRepo({ cargoVersion: "1.7.1", tauriVersion: "1.7.1" });
  try {
    const res = checkRelease(tmp, { tag: "1.7.1" });
    assert.equal(res.ok, false);
    assert.ok(
      res.errors.some((e) => e.includes('missing the leading "v"') && e.includes("v1.7.1")),
      `Unexpected errors: ${res.errors.join("; ")}`
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("checkRelease fails with clear message when Cargo.toml and tauri.conf.json differ", () => {
  const tmp = makeTempRepo({ cargoVersion: "1.7.2", tauriVersion: "1.7.1" });
  try {
    const withTag = checkRelease(tmp, { tag: "v1.7.2" });
    assert.equal(withTag.ok, false);
    assert.ok(
      withTag.errors.some(
        (e) =>
          e.includes("core-engine/Cargo.toml") &&
          e.includes("core-engine/tauri.conf.json") &&
          e.includes("1.7.2") &&
          e.includes("1.7.1")
      ),
      `Unexpected errors with tag: ${withTag.errors.join("; ")}`
    );

    const noTag = checkRelease(tmp, { tag: "" });
    assert.equal(noTag.ok, false);
    assert.ok(
      noTag.errors.some(
        (e) =>
          e.includes("core-engine/Cargo.toml") &&
          e.includes("core-engine/tauri.conf.json") &&
          e.includes("1.7.2") &&
          e.includes("1.7.1")
      ),
      `Unexpected errors without tag: ${noTag.errors.join("; ")}`
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("checkRelease fails when public update key is missing or endpoint differs", () => {
  const missingKey = makeTempRepo({ pubkey: "" });
  const badEndpoint = makeTempRepo({ endpoints: ["https://example.com/latest.json"] });
  try {
    const keyRes = checkRelease(missingKey, { tag: "v1.7.1" });
    assert.equal(keyRes.ok, false);
    assert.ok(keyRes.errors.includes("The public update key is missing"));

    const epRes = checkRelease(badEndpoint, { tag: "v1.7.1" });
    assert.equal(epRes.ok, false);
    assert.ok(epRes.errors.some((e) => e.includes("plugins.updater.endpoints")));
  } finally {
    fs.rmSync(missingKey, { recursive: true, force: true });
    fs.rmSync(badEndpoint, { recursive: true, force: true });
  }
});

test("validateLatestJson rejects missing processor, missing signature, and wrong version", () => {
  assert.equal(validateLatestJson(makeValidLatestJson(), "1.7.1").ok, true);

  const missingArch = makeValidLatestJson();
  delete missingArch.platforms["windows-aarch64"];
  const archRes = validateLatestJson(missingArch, "1.7.1");
  assert.equal(archRes.ok, false);
  assert.ok(archRes.errors.some((e) => e.includes("windows-aarch64")));

  const missingSig = makeValidLatestJson();
  missingSig.platforms["windows-x86_64"].signature = "   ";
  const sigRes = validateLatestJson(missingSig, "1.7.1");
  assert.equal(sigRes.ok, false);
  assert.ok(sigRes.errors.some((e) => e.includes("signature")));

  const wrongVer = validateLatestJson(makeValidLatestJson({ version: "1.7.0" }), "1.7.1");
  assert.equal(wrongVer.ok, false);
  assert.ok(wrongVer.errors.some((e) => e.includes("1.7.0") && e.includes("1.7.1")));
});

test("real repository checkRelease matches whether the public update key is configured", () => {
  const repoRoot = path.resolve(__dirname, "..");
  const updaterCfg = readUpdaterConfig(repoRoot);
  const res = checkRelease(repoRoot, { tag: "v1.7.1" });
  if (!updaterCfg.pubkey) {
    assert.equal(res.ok, false);
    assert.deepEqual(res.errors, ["The public update key is missing"]);
  } else {
    assert.equal(res.ok, true, res.errors.join("\n"));
    assert.deepEqual(res.errors, []);
  }
});

test("check-release CLI reads RELEASE_TAG and validates --latest-json", () => {
  const matching = makeTempRepo({ cargoVersion: "1.7.1", tauriVersion: "1.7.1" });
  const mismatch = makeTempRepo({ cargoVersion: "1.7.2", tauriVersion: "1.7.1" });
  const latestPath = path.join(matching, "latest.json");
  fs.writeFileSync(latestPath, JSON.stringify(makeValidLatestJson()), "utf8");
  const badLatestPath = path.join(matching, "bad-latest.json");
  const badObj = makeValidLatestJson();
  delete badObj.platforms["windows-aarch64"];
  fs.writeFileSync(badLatestPath, JSON.stringify(badObj), "utf8");

  try {
    const okTag = runCli({ repoRoot: matching, releaseTag: "v1.7.1" });
    assert.equal(okTag.status, 0, okTag.stderr);
    assert.match(okTag.stdout, /Release check OK \(v1\.7\.1, tag v1\.7\.1\)\./);

    const okEmpty = runCli({ repoRoot: matching, releaseTag: "" });
    assert.equal(okEmpty.status, 0, okEmpty.stderr);
    assert.match(okEmpty.stdout, /Release check OK \(v1\.7\.1, no tag\)\./);

    const okRef = runCli({ repoRoot: matching, releaseTag: "", releaseRef: "refs/tags/v1.7.1" });
    assert.equal(okRef.status, 0, okRef.stderr);
    assert.match(okRef.stdout, /Release check OK \(v1\.7\.1, tag v1\.7\.1\)\./);

    const badTag = runCli({ repoRoot: matching, releaseTag: "v9.9.9" });
    assert.notEqual(badTag.status, 0);
    assert.match(badTag.stderr, /v9\.9\.9/);
    assert.match(badTag.stderr, /v1\.7\.1/);

    const badNoV = runCli({ repoRoot: matching, releaseTag: "1.7.1" });
    assert.notEqual(badNoV.status, 0);
    assert.match(badNoV.stderr, /missing the leading "v"/);

    const badMismatch = runCli({ repoRoot: mismatch, releaseTag: "v1.7.2" });
    assert.notEqual(badMismatch.status, 0);
    assert.match(badMismatch.stderr, /Cargo\.toml/);
    assert.match(badMismatch.stderr, /tauri\.conf\.json/);

    const okLatest = runCli({
      repoRoot: matching,
      extraArgs: ["--latest-json", latestPath, "--expected-version", "1.7.1"],
    });
    assert.equal(okLatest.status, 0, okLatest.stderr);
    assert.match(okLatest.stdout, /latest\.json check OK \(v1\.7\.1\)\./);

    const badLatest = runCli({
      repoRoot: matching,
      extraArgs: ["--latest-json", badLatestPath, "--expected-version", "1.7.1"],
    });
    assert.notEqual(badLatest.status, 0);
    assert.match(badLatest.stderr, /windows-aarch64/);
  } finally {
    fs.rmSync(matching, { recursive: true, force: true });
    fs.rmSync(mismatch, { recursive: true, force: true });
  }
});
