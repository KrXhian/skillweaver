param(
  [string]$KatexVersion = "0.16.22"
)

$ErrorActionPreference = "Stop"

$repoRoot = Split-Path -Parent $PSScriptRoot
$katexDir = Join-Path $repoRoot "ui\vendor\katex"
$fontsDir = Join-Path $katexDir "fonts"
New-Item -ItemType Directory -Force -Path $fontsDir | Out-Null

$baseUrl = "https://cdn.jsdelivr.net/npm/katex@$KatexVersion/dist/"
$utf8NoBom = [System.Text.UTF8Encoding]::new($false)

# 1. Fetch katex.min.js
$jsResp = Invoke-WebRequest -Uri ($baseUrl + "katex.min.js") -UseBasicParsing -TimeoutSec 30
if ($jsResp.StatusCode -ne 200 -or [string]::IsNullOrWhiteSpace($jsResp.Content)) {
  throw "Failed to fetch katex.min.js from $baseUrl"
}
$jsPath = Join-Path $katexDir "katex.min.js"
[System.IO.File]::WriteAllText($jsPath, $jsResp.Content, $utf8NoBom)

# 2. Fetch katex.min.css and strip .woff / .ttf / .eot fallbacks so only .woff2 fonts remain
$cssResp = Invoke-WebRequest -Uri ($baseUrl + "katex.min.css") -UseBasicParsing -TimeoutSec 30
if ($cssResp.StatusCode -ne 200 -or [string]::IsNullOrWhiteSpace($cssResp.Content)) {
  throw "Failed to fetch katex.min.css from $baseUrl"
}

$rawCss = $cssResp.Content
$trimmedCss = [regex]::Replace(
  $rawCss,
  'src:\s*url\((fonts/[^)]+\.woff2)\)\s*format\("woff2"\)(?:\s*,\s*url\([^)]+\)\s*format\("[^"]+"\))+',
  'src:url($1) format("woff2")'
)
$cssPath = Join-Path $katexDir "katex.min.css"
[System.IO.File]::WriteAllText($cssPath, $trimmedCss, $utf8NoBom)

# 3. Extract unique .woff2 font filenames and download them
$fontMatches = [regex]::Matches($trimmedCss, 'fonts/(KaTeX_[^)"'']+\.woff2)')
$fontNames = $fontMatches | ForEach-Object { $_.Groups[1].Value } | Sort-Object -Unique
if ($fontNames.Count -eq 0) {
  throw "No .woff2 font URLs found in trimmed katex.min.css"
}

# Remove any stale font files before downloading
Get-ChildItem -Path $fontsDir -File -ErrorAction SilentlyContinue | Remove-Item -Force

$totalFontBytes = 0
foreach ($fontName in $fontNames) {
  $outFont = Join-Path $fontsDir $fontName
  Invoke-WebRequest -Uri ($baseUrl + "fonts/" + $fontName) -OutFile $outFont -UseBasicParsing -TimeoutSec 30
  $totalFontBytes += (Get-Item $outFont).Length
}

$jsBytes = (Get-Item $jsPath).Length
$cssBytes = (Get-Item $cssPath).Length
$totalBytes = $jsBytes + $cssBytes + $totalFontBytes
Write-Output ("Updated ui/vendor/katex/ (KaTeX $KatexVersion): JS=$jsBytes B, CSS=$cssBytes B, $($fontNames.Count) .woff2 fonts=$totalFontBytes B, total=$totalBytes B")
