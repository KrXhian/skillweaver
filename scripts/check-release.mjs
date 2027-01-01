// Copyright 2026 Frobbly Foundation
// Validates that core-engine/Cargo.toml and core-engine/tauri.conf.json versions match,
// and when a release tag is provided, that the tag equals "v" + that version.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const defaultRepoRoot = path.resolve(__dirname, "..");
export const PRODUCTION_UPDATE_ENDPOINT = "https://skillweaver.ai/updates/latest.json";

export function readUpdaterConfig(repoRoot) {
  const tauriPath = path.join(repoRoot, "core-engine", "tauri.conf.json");
  const raw = fs.readFileSync(tauriPath, "utf8");
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Could not parse core-engine/tauri.conf.json: ${err.message}`);
  }
  const updater = parsed?.plugins?.updater || {};
  return {
    pubkey: typeof updater.pubkey === "string" ? updater.pubkey.trim() : "",
    endpoints: Array.isArray(updater.endpoints) ? updater.endpoints : [],
  };
}

export function validateLatestJson(rawOrObj, expectedVersion = "") {
  const errors = [];
  let data = rawOrObj;
  if (typeof rawOrObj === "string") {
    try {
      data = JSON.parse(rawOrObj);
    } catch (err) {
      return { ok: false, errors: [`latest.json is not valid JSON: ${err.message}`] };
    }
  }
  if (!data || typeof data !== "object") {
    return { ok: false, errors: ["latest.json must be a JSON object"] };
  }
  const version = typeof data.version === "string" ? data.version.trim() : "";
  if (!version) {
    errors.push("latest.json is missing version");
  } else if (expectedVersion && version !== String(expectedVersion).trim().replace(/^v/i, "")) {
    errors.push(
      `latest.json version "${version}" does not match expected version "${expectedVersion}"`
    );
  }
  if (typeof data.pub_date !== "string" || !data.pub_date.trim()) {
    errors.push("latest.json is missing pub_date");
  }
  const platforms = data.platforms && typeof data.platforms === "object" ? data.platforms : null;
  if (!platforms) {
    errors.push("latest.json is missing platforms object");
  } else {
    for (const archKey of ["windows-x86_64", "windows-aarch64"]) {
      const entry = platforms[archKey];
      if (!entry || typeof entry !== "object") {
        errors.push(`latest.json is missing platform "${archKey}"`);
        continue;
      }
      if (typeof entry.url !== "string" || !entry.url.startsWith("https://")) {
        errors.push(`latest.json platform "${archKey}" is missing a valid https:// url`);
      }
      if (typeof entry.signature !== "string" || !entry.signature.trim()) {
        errors.push(`latest.json platform "${archKey}" is missing signature`);
      }
    }
  }
  return { ok: errors.length === 0, errors, data };
}

export function readCargoVersion(repoRoot) {
  const cargoPath = path.join(repoRoot, "core-engine", "Cargo.toml");
  const text = fs.readFileSync(cargoPath, "utf8").replace(/\r\n/g, "\n");
  const lines = text.split("\n");
  let inPackage = false;
  for (const line of lines) {
    const headerMatch = line.match(/^\s*\[([^\]]+)\]\s*$/);
    if (headerMatch) {
      inPackage = headerMatch[1].trim() === "package";
      continue;
    }
    if (!inPackage) continue;
    const versionMatch = line.match(/^\s*version\s*=\s*"([^"]+)"\s*(?:#.*)?$/);
    if (versionMatch) {
      return versionMatch[1].trim();
    }
  }
  throw new Error("Could not read [package] version from core-engine/Cargo.toml");
}

export function readTauriVersion(repoRoot) {
  const tauriPath = path.join(repoRoot, "core-engine", "tauri.conf.json");
  const raw = fs.readFileSync(tauriPath, "utf8");
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Could not parse core-engine/tauri.conf.json: ${err.message}`);
  }
  if (typeof parsed.version !== "string" || parsed.version.trim().length === 0) {
    throw new Error("Could not read version string from core-engine/tauri.conf.json");
  }
  return parsed.version.trim();
}

export function checkRelease(repoRoot = defaultRepoRoot, { tag = "", requireTag = false } = {}) {
  const errors = [];
  let cargoVersion = "";
  let tauriVersion = "";

  try {
    cargoVersion = readCargoVersion(repoRoot);
  } catch (err) {
    errors.push(err.message);
  }

  try {
    tauriVersion = readTauriVersion(repoRoot);
  } catch (err) {
    errors.push(err.message);
  }

  if (cargoVersion && tauriVersion && cargoVersion !== tauriVersion) {
    errors.push(
      `Version mismatch: core-engine/Cargo.toml has "${cargoVersion}", core-engine/tauri.conf.json has "${tauriVersion}"`
    );
  }

  try {
    const updaterCfg = readUpdaterConfig(repoRoot);
    if (!updaterCfg.pubkey) {
      errors.push("The public update key is missing");
    }
    if (
      updaterCfg.endpoints.length !== 1 ||
      updaterCfg.endpoints[0] !== PRODUCTION_UPDATE_ENDPOINT
    ) {
      errors.push(
        `plugins.updater.endpoints must be exactly ["${PRODUCTION_UPDATE_ENDPOINT}"]`
      );
    }
  } catch (err) {
    errors.push(err.message);
  }

  const rawTag = String(tag ?? "").trim();
  const normalizedTag = rawTag.startsWith("refs/tags/")
    ? rawTag.slice("refs/tags/".length)
    : rawTag;

  if (normalizedTag.length > 0) {
    if (!normalizedTag.startsWith("v")) {
      const hint = cargoVersion ? ` (expected "v${cargoVersion}")` : "";
      errors.push(`Release tag "${normalizedTag}" is missing the leading "v" prefix${hint}`);
    } else if (cargoVersion && normalizedTag !== `v${cargoVersion}`) {
      errors.push(
        `Release tag "${normalizedTag}" does not match core-engine/Cargo.toml version "${cargoVersion}" (expected "v${cargoVersion}")`
      );
    }
  } else if (requireTag) {
    const hint = cargoVersion ? ` (expected "v${cargoVersion}")` : "";
    errors.push(`Release tag is missing${hint}`);
  }

  return {
    ok: errors.length === 0,
    errors,
    cargoVersion,
    tauriVersion,
    tag: normalizedTag,
  };
}

function resolveEnvTag() {
  if (process.env.RELEASE_TAG && process.env.RELEASE_TAG.trim() !== "") {
    return process.env.RELEASE_TAG.trim();
  }
  if (process.env.RELEASE_REF && process.env.RELEASE_REF.startsWith("refs/tags/")) {
    return process.env.RELEASE_REF.slice("refs/tags/".length);
  }
  return "";
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const latestIdx = args.indexOf("--latest-json");
  if (latestIdx !== -1) {
    const latestPath = args[latestIdx + 1];
    if (!latestPath) {
      console.error("Missing path after --latest-json");
      process.exit(1);
    }
    const verIdx = args.indexOf("--expected-version");
    const expectedVer = verIdx !== -1 && args[verIdx + 1] ? args[verIdx + 1] : "";
    let raw = "";
    try {
      raw = fs.readFileSync(path.resolve(latestPath), "utf8");
    } catch (err) {
      console.error(`Could not read latest.json at ${latestPath}: ${err.message}`);
      process.exit(1);
    }
    const res = validateLatestJson(raw, expectedVer);
    if (!res.ok) {
      console.error("latest.json check FAILED:");
      for (const err of res.errors) {
        console.error(`  - ${err}`);
      }
      process.exit(1);
    }
    console.log(`latest.json check OK (v${res.data.version}).`);
    process.exit(0);
  }
  const repoRoot = process.env.RELEASE_REPO_ROOT
    ? path.resolve(process.env.RELEASE_REPO_ROOT)
    : defaultRepoRoot;
  const tag = resolveEnvTag();
  const res = checkRelease(repoRoot, { tag });
  if (!res.ok) {
    console.error("Release check FAILED:");
    for (const err of res.errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }
  const suffix = res.tag ? `, tag ${res.tag}` : ", no tag";
  console.log(`Release check OK (v${res.cargoVersion}${suffix}).`);
}
