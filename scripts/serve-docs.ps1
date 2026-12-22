# Copyright 2026 Frobbly Foundation
# Lightweight local static HTTP server for previewing docs/ and docs/demo/.
param(
  [int]$Port = 4173,
  [switch]$Open
)
$ErrorActionPreference = "Stop"

$repoRoot = Split-Path -Parent $PSScriptRoot
$docsRoot = Join-Path $repoRoot "docs"
$url = "http://127.0.0.1:$Port/"

$mimeMap = @{
  ".html"  = "text/html; charset=utf-8"
  ".js"    = "application/javascript; charset=utf-8"
  ".mjs"   = "application/javascript; charset=utf-8"
  ".css"   = "text/css; charset=utf-8"
  ".json"  = "application/json; charset=utf-8"
  ".svg"   = "image/svg+xml"
  ".png"   = "image/png"
  ".jpg"   = "image/jpeg"
  ".jpeg"  = "image/jpeg"
  ".webp"  = "image/webp"
  ".ico"   = "image/x-icon"
  ".woff"  = "font/woff"
  ".woff2" = "font/woff2"
  ".ttf"   = "font/ttf"
  ".xml"   = "application/xml; charset=utf-8"
  ".txt"   = "text/plain; charset=utf-8"
}

$listener = New-Object System.Net.HttpListener
$listener.Prefixes.Add($url)
$listener.Start()

Write-Host "Skillweaver docs server running at:"
Write-Host "  Homepage + embedded demo: $url"
Write-Host "  Fullscreen demo:          ${url}demo/"
Write-Host "Press Ctrl+C to stop."

if ($Open) {
  Start-Process $url
}

try {
  $pendingTask = $listener.GetContextAsync()
  while ($listener.IsListening) {
    if (-not $pendingTask.Wait(200)) {
      continue
    }
    $ctx = $pendingTask.GetAwaiter().GetResult()
    $pendingTask = $listener.GetContextAsync()
    try {
      $reqPath = [Uri]::UnescapeDataString($ctx.Request.Url.AbsolutePath)
      if ($reqPath -eq "/") {
        $reqPath = "/index.html"
      } elseif ($reqPath.EndsWith("/")) {
        $reqPath += "index.html"
      }
      $localPath = Join-Path $docsRoot ($reqPath.TrimStart("/").Replace("/", "\"))
      if ((Test-Path $localPath) -and (Get-Item $localPath).PSIsContainer) {
        $localPath = Join-Path $localPath "index.html"
      }
      $fullRoot = [IO.Path]::GetFullPath($docsRoot)
      $fullLocal = [IO.Path]::GetFullPath($localPath)
      if (-not $fullLocal.StartsWith($fullRoot, [StringComparison]::OrdinalIgnoreCase)) {
        $ctx.Response.StatusCode = 403
      } elseif (Test-Path $fullLocal -PathType Leaf) {
        $ext = [IO.Path]::GetExtension($fullLocal).ToLowerInvariant()
        $ctx.Response.ContentType = if ($mimeMap.ContainsKey($ext)) { $mimeMap[$ext] } else { "application/octet-stream" }
        $bytes = [IO.File]::ReadAllBytes($fullLocal)
        $ctx.Response.ContentLength64 = $bytes.Length
        $ctx.Response.StatusCode = 200
        $ctx.Response.OutputStream.Write($bytes, 0, $bytes.Length)
      } else {
        $ctx.Response.StatusCode = 404
      }
    } finally {
      $ctx.Response.OutputStream.Close()
    }
  }
} finally {
  $listener.Stop()
  $listener.Close()
}
