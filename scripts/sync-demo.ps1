# Copyright 2026 Frobbly Foundation
# Syncs the exact desktop UI under ui/ into docs/demo/ for the static web demo.
# Stages into docs/.demo-staging first so a partial failure never leaves docs/demo/ empty.
# Preserves docs/demo/demo-shim.js and the wrapper docs/demo/index.html, writes ui/index.html
# to docs/demo/app.html (injecting demo-shim.js before app.js), and syncs APP_VERSION from Cargo.toml.
param()
$ErrorActionPreference = "Stop"

$repoRoot = Split-Path -Parent $PSScriptRoot
$srcDir = Join-Path $repoRoot "ui"
$dstDir = Join-Path $repoRoot "docs\demo"
$stagingDir = Join-Path $repoRoot "docs\.demo-staging"
$cargoToml = Join-Path $repoRoot "core-engine\Cargo.toml"

if (-not (Test-Path $srcDir)) {
  throw "Source ui/ directory not found at $srcDir"
}
if (-not (Test-Path $cargoToml)) {
  throw "Cargo.toml not found at $cargoToml"
}

$cargoText = [IO.File]::ReadAllText($cargoToml, [Text.Encoding]::UTF8)
$verMatch = [regex]::Match($cargoText, '(?m)^version\s*=\s*"([^"]+)"')
if (-not $verMatch.Success) {
  throw "Could not read version from core-engine/Cargo.toml"
}
$appVersion = $verMatch.Groups[1].Value

if (Test-Path $stagingDir) {
  Remove-Item -Path $stagingDir -Recurse -Force
}
New-Item -ItemType Directory -Force $stagingDir | Out-Null

# Preserve demo-shim.js and wrapper index.html
$shimSrc = Join-Path $dstDir "demo-shim.js"
$wrapperSrc = Join-Path $dstDir "index.html"
if (Test-Path $shimSrc) {
  $shimText = [IO.File]::ReadAllText($shimSrc, [Text.Encoding]::UTF8)
  $shimText = [regex]::Replace($shimText, 'var APP_VERSION = "[^"]+";', ('var APP_VERSION = "' + $appVersion + '";'), 1)
  [IO.File]::WriteAllText((Join-Path $stagingDir "demo-shim.js"), $shimText, (New-Object Text.UTF8Encoding($false)))
}
if (Test-Path $wrapperSrc) {
  Copy-Item -Path $wrapperSrc -Destination (Join-Path $stagingDir "index.html") -Force
}

# Copy all files from ui/ excluding *.test.js, mapping ui/index.html -> app.html
Get-ChildItem -Path $srcDir -Recurse -File | Where-Object { $_.Name -notlike "*.test.js" } | ForEach-Object {
  $rel = $_.FullName.Substring($srcDir.Length).TrimStart("\", "/")
  if ($rel -eq "index.html") {
    $target = Join-Path $stagingDir "app.html"
  } else {
    $target = Join-Path $stagingDir $rel
  }
  $targetParent = Split-Path -Parent $target
  if (-not (Test-Path $targetParent)) {
    New-Item -ItemType Directory -Force $targetParent | Out-Null
  }
  Copy-Item -Path $_.FullName -Destination $target -Force
}

# Patch docs/.demo-staging/app.html to load demo-shim.js before app.js and set demo title
$appHtmlPath = Join-Path $stagingDir "app.html"
$html = [IO.File]::ReadAllText($appHtmlPath, [Text.Encoding]::UTF8)
$html = [regex]::Replace($html, "<title>.*?</title>", "<title>Skillweaver - Interactive Web Demo</title>", 1)
$scriptTag = '<script type="module" src="app.js"></script>'
$shimTag = '<script src="./demo-shim.js"></script>'
if ($html.Contains($scriptTag) -and -not $html.Contains("demo-shim.js")) {
  $html = $html.Replace($scriptTag, "$shimTag`r`n  $scriptTag")
}
[IO.File]::WriteAllText($appHtmlPath, $html, (New-Object Text.UTF8Encoding($false)))

# Swap staging into docs/demo safely
$backupDir = Join-Path $repoRoot "docs\.demo-prev"
if (Test-Path $backupDir) {
  Remove-Item -Path $backupDir -Recurse -Force
}
if (Test-Path $dstDir) {
  Rename-Item -Path $dstDir -NewName ".demo-prev"
}
try {
  Rename-Item -Path $stagingDir -NewName "demo"
  if (Test-Path $backupDir) {
    Remove-Item -Path $backupDir -Recurse -Force
  }
} catch {
  if ((Test-Path $backupDir) -and -not (Test-Path $dstDir)) {
    Rename-Item -Path $backupDir -NewName "demo"
  }
  throw
}

$copied = (Get-ChildItem -Path $dstDir -Recurse -File).Count
$totalMb = ((Get-ChildItem -Path $dstDir -Recurse -File | Measure-Object -Property Length -Sum).Sum) / 1MB
Write-Host ("Synced ui/ -> docs/demo/ v{0} ({1} files, {2:N2} MB)" -f $appVersion, $copied, $totalMb)
