# Copyright 2026 Frobbly Foundation
# Syncs the exact desktop UI under ui/ into docs/demo/ for the static web demo.
# Preserves docs/demo/demo-shim.js and injects it right before app.js in docs/demo/index.html.
param()
$ErrorActionPreference = "Stop"

$repoRoot = Split-Path -Parent $PSScriptRoot
$srcDir = Join-Path $repoRoot "ui"
$dstDir = Join-Path $repoRoot "docs\demo"
$shimPath = Join-Path $dstDir "demo-shim.js"

if (-not (Test-Path $srcDir)) {
  throw "Source ui/ directory not found at $srcDir"
}

New-Item -ItemType Directory -Force $dstDir | Out-Null

# Save demo-shim.js if it already exists
$shimBackup = $null
if (Test-Path $shimPath) {
  $shimBackup = [IO.File]::ReadAllBytes($shimPath)
}

# Clean destination except demo-shim.js
Get-ChildItem -Path $dstDir -Force | ForEach-Object {
  if ($_.Name -ne "demo-shim.js") {
    Remove-Item -Path $_.FullName -Recurse -Force
  }
}

# Copy all files from ui/ excluding any *.test.js files
Get-ChildItem -Path $srcDir -Recurse -File | Where-Object { $_.Name -notlike "*.test.js" } | ForEach-Object {
  $rel = $_.FullName.Substring($srcDir.Length).TrimStart("\", "/")
  $target = Join-Path $dstDir $rel
  $targetParent = Split-Path -Parent $target
  if (-not (Test-Path $targetParent)) {
    New-Item -ItemType Directory -Force $targetParent | Out-Null
  }
  Copy-Item -Path $_.FullName -Destination $target -Force
}

if ($null -ne $shimBackup) {
  [IO.File]::WriteAllBytes($shimPath, $shimBackup)
}

# Patch docs/demo/index.html to load demo-shim.js before app.js and set demo title
$indexPath = Join-Path $dstDir "index.html"
$html = [IO.File]::ReadAllText($indexPath, [Text.Encoding]::UTF8)

$html = [regex]::Replace($html, "<title>.*?</title>", "<title>Skillweaver - Interactive Web Demo</title>", 1)

$scriptTag = '<script type="module" src="app.js"></script>'
$shimTag = '<script src="./demo-shim.js"></script>'
if ($html.Contains($scriptTag) -and -not $html.Contains("demo-shim.js")) {
  $html = $html.Replace($scriptTag, "$shimTag`r`n  $scriptTag")
}

[IO.File]::WriteAllText($indexPath, $html, (New-Object Text.UTF8Encoding($false)))

$copied = (Get-ChildItem -Path $dstDir -Recurse -File).Count
$totalMb = ((Get-ChildItem -Path $dstDir -Recurse -File | Measure-Object -Property Length -Sum).Sum) / 1MB
Write-Host ("Synced ui/ -> docs/demo/ ({0} files, {1:N2} MB)" -f $copied, $totalMb)
