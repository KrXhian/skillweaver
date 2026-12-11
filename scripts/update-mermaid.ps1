param(
  [string]$MermaidVersion = "11.4.1"
)

$ErrorActionPreference = "Stop"

$repoRoot = Split-Path -Parent $PSScriptRoot
$mermaidDir = Join-Path $repoRoot "ui\vendor\mermaid"
New-Item -ItemType Directory -Force -Path $mermaidDir | Out-Null

$url = "https://cdn.jsdelivr.net/npm/mermaid@$MermaidVersion/dist/mermaid.min.js"
$utf8NoBom = [System.Text.UTF8Encoding]::new($false)

$jsResp = Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 60
if ($jsResp.StatusCode -ne 200 -or [string]::IsNullOrWhiteSpace($jsResp.Content)) {
  throw "Failed to fetch mermaid.min.js from $url"
}

$jsPath = Join-Path $mermaidDir "mermaid.min.js"
[System.IO.File]::WriteAllText($jsPath, $jsResp.Content, $utf8NoBom)

$jsBytes = (Get-Item $jsPath).Length
Write-Output ("Updated ui/vendor/mermaid/ (Mermaid $MermaidVersion): JS=$jsBytes B")
