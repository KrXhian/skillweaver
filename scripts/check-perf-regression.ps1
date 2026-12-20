# Copyright 2026 Frobbly Foundation
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     https://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

param(
  [string]$BaselinePath = "scripts/perf-baseline-v1.6.3.json",
  [string]$FromLogPath = "",
  [string]$RawLogOutPath = "",
  [int]$Runs = 3,
  [string]$CargoTargetDir = "",
  [switch]$RunBenchmarks
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

function Get-Median {
  param([double[]]$Values)
  if (-not $Values -or $Values.Count -eq 0) {
    throw "Cannot compute median of empty array"
  }
  $sorted = @($Values | Sort-Object)
  $n = $sorted.Count
  if (($n % 2) -eq 1) {
    return [double]$sorted[[int][math]::Floor($n / 2)]
  }
  return ([double]$sorted[($n / 2) - 1] + [double]$sorted[$n / 2]) / 2.0
}

if (-not (Test-Path -LiteralPath $BaselinePath)) {
  Write-Error "Baseline file not found: $BaselinePath"
  exit 1
}

$baseline = Get-Content -LiteralPath $BaselinePath -Raw | ConvertFrom-Json
$requiredBenchKeys = @(
  "cold_graph_ms",
  "warm_graph_ms",
  "warm_restart_swidx_ms",
  "incremental_1edit_ms",
  "warm_search_ms"
)

$rawLog = ""
if ($FromLogPath) {
  if (-not (Test-Path -LiteralPath $FromLogPath)) {
    Write-Error "Log file not found: $FromLogPath"
    exit 1
  }
  $rawLog = Get-Content -LiteralPath $FromLogPath -Raw
} elseif ($RunBenchmarks) {
  if ($Runs -lt 1) {
    Write-Error "Runs must be >= 1"
    exit 1
  }
  $prevTarget = $env:CARGO_TARGET_DIR
  if ($CargoTargetDir) {
    $env:CARGO_TARGET_DIR = $CargoTargetDir
  }
  try {
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
      $lines = New-Object System.Collections.Generic.List[string]
      for ($i = 1; $i -le $Runs; $i++) {
        Write-Host "Running bench_10k_vault_disk_and_cache ($i/$Runs)..."
        $out = & cargo test --release --locked --manifest-path core-engine/Cargo.toml --lib bench_10k_vault_disk_and_cache -- --ignored --test-threads=1 --nocapture 2>&1
        $code = $LASTEXITCODE
        $text = ($out | ForEach-Object { "$_" }) -join "`n"
        $lines.Add($text)
        if ($code -ne 0) {
          Write-Host $text
          Write-Error "bench_10k_vault_disk_and_cache run $i failed with exit code $code"
          exit $code
        }
        $matched = $text -split "`r?`n" | Where-Object { $_ -match "BENCH_10K\s" }
        foreach ($m in $matched) { Write-Host $m }
      }

      Write-Host "Running isolated history_bench_autosave_overhead_timing_gate..."
      $hOut = & cargo test --release --locked --manifest-path core-engine/Cargo.toml --test history_integration history_bench_autosave_overhead_timing_gate -- --ignored --test-threads=1 --nocapture 2>&1
      $hCode = $LASTEXITCODE
      $hText = ($hOut | ForEach-Object { "$_" }) -join "`n"
      $lines.Add($hText)
      if ($hCode -ne 0) {
        Write-Host $hText
        Write-Error "history_bench_autosave_overhead_timing_gate failed with exit code $hCode"
        exit $hCode
      }
      $hMatched = $hText -split "`r?`n" | Where-Object { $_ -match "HISTORY_TIMING_GATE\s" }
      foreach ($m in $hMatched) { Write-Host $m }

      $rawLog = ($lines -join "`n")
    } finally {
      $ErrorActionPreference = $prevEap
    }
  } finally {
    if ($CargoTargetDir) {
      $env:CARGO_TARGET_DIR = $prevTarget
    }
  }
} else {
  Write-Error "Specify either -RunBenchmarks or -FromLogPath <file>"
  exit 1
}

$benchSamples = @{}
foreach ($k in $requiredBenchKeys) {
  $benchSamples[$k] = New-Object System.Collections.Generic.List[double]
}
$historySamples = New-Object System.Collections.Generic.List[double]
$benchLineCount = 0
$historyLineCount = 0
$failures = New-Object System.Collections.Generic.List[string]

if ($RawLogOutPath) {
  $outParent = Split-Path -Parent $RawLogOutPath
  if ($outParent -and -not (Test-Path -LiteralPath $outParent)) {
    New-Item -ItemType Directory -Path $outParent -Force | Out-Null
  }
  Set-Content -LiteralPath $RawLogOutPath -Value $rawLog -Encoding UTF8
}

function ConvertTo-StrictFiniteNonNegativeDouble {
  param([string]$RawValue)
  if ($RawValue -notmatch '^\d+(?:\.\d+)?$') {
    return $null
  }
  $parsed = 0.0
  $styles = [System.Globalization.NumberStyles]::AllowDecimalPoint
  $ok = [double]::TryParse($RawValue, $styles, [System.Globalization.CultureInfo]::InvariantCulture, [ref]$parsed)
  if (-not $ok -or [double]::IsNaN($parsed) -or [double]::IsInfinity($parsed) -or $parsed -lt 0.0) {
    return $null
  }
  return $parsed
}

foreach ($line in ($rawLog -split "`r?`n")) {
  $trimmed = $line.Trim()
  if ($trimmed -cmatch '^BENCH_10K(?:\s+|$)') {
    $benchLineCount++
    $tokens = @($trimmed -split '\s+')
    $seenKeys = New-Object 'System.Collections.Generic.Dictionary[string,string]' ([System.StringComparer]::Ordinal)
    $lineValid = $true
    for ($ti = 1; $ti -lt $tokens.Count; $ti++) {
      $tok = $tokens[$ti]
      if ($tok -cnotmatch '^([A-Za-z0-9_]+)=(.+)$') {
        $failures.Add("Malformed BENCH_10K token '$tok': $trimmed")
        $lineValid = $false
        continue
      }
      $tokKey = $Matches[1]
      $tokVal = $Matches[2]
      if ($seenKeys.ContainsKey($tokKey)) {
        $failures.Add("Duplicate key '$tokKey' in BENCH_10K line: $trimmed")
        $lineValid = $false
        continue
      }
      $seenKeys[$tokKey] = $tokVal
    }
    if (-not $lineValid) {
      continue
    }
    foreach ($k in $requiredBenchKeys) {
      if (-not $seenKeys.ContainsKey($k)) {
        $failures.Add("Malformed BENCH_10K line (missing exact key '$k'): $trimmed")
        continue
      }
      $rawVal = $seenKeys[$k]
      $val = ConvertTo-StrictFiniteNonNegativeDouble $rawVal
      if ($null -eq $val) {
        $failures.Add("Malformed numeric value for '$k': '$rawVal' in line: $trimmed")
        continue
      }
      $benchSamples[$k].Add([double]$val)
    }
  }
  if ($trimmed -cmatch '^HISTORY_TIMING_GATE(?:\s+|$)') {
    $historyLineCount++
    $tokens = @($trimmed -split '\s+')
    $seenKeys = New-Object 'System.Collections.Generic.Dictionary[string,string]' ([System.StringComparer]::Ordinal)
    $lineValid = $true
    for ($ti = 1; $ti -lt $tokens.Count; $ti++) {
      $tok = $tokens[$ti]
      if ($tok -cnotmatch '^([A-Za-z0-9_]+)=(.+)$') {
        $failures.Add("Malformed HISTORY_TIMING_GATE token '$tok': $trimmed")
        $lineValid = $false
        continue
      }
      $tokKey = $Matches[1]
      $tokVal = $Matches[2]
      if ($seenKeys.ContainsKey($tokKey)) {
        $failures.Add("Duplicate key '$tokKey' in HISTORY_TIMING_GATE line: $trimmed")
        $lineValid = $false
        continue
      }
      $seenKeys[$tokKey] = $tokVal
    }
    if (-not $lineValid) {
      continue
    }
    if (-not $seenKeys.ContainsKey("combined")) {
      $failures.Add("Malformed HISTORY_TIMING_GATE line (missing exact key 'combined'): $trimmed")
      continue
    }
    $combinedRaw = $seenKeys["combined"]
    if ($combinedRaw -cnotmatch '^\(med=([^,]+),p95=([^)]+)\)$') {
      $failures.Add("Malformed HISTORY_TIMING_GATE combined value '$combinedRaw': $trimmed")
      continue
    }
    $medRaw = $Matches[1]
    $p95Raw = $Matches[2]
    $hMedVal = ConvertTo-StrictFiniteNonNegativeDouble $medRaw
    $hP95Val = ConvertTo-StrictFiniteNonNegativeDouble $p95Raw
    if ($null -eq $hMedVal -or $null -eq $hP95Val) {
      $failures.Add("Malformed numeric values in HISTORY_TIMING_GATE combined='$combinedRaw': $trimmed")
      continue
    }
    $historySamples.Add([double]$hMedVal)
  }
}

if ($benchLineCount -eq 0) {
  $failures.Add("Missing required BENCH_10K output lines")
}
if ($historyLineCount -eq 0) {
  $failures.Add("Missing required HISTORY_TIMING_GATE output line")
} elseif ($historyLineCount -gt 1) {
  $failures.Add("Expected exactly 1 HISTORY_TIMING_GATE sample line, got $historyLineCount")
}
if (($RunBenchmarks -or $PSBoundParameters.ContainsKey("Runs")) -and $benchLineCount -ne $Runs) {
  $failures.Add("Expected $Runs BENCH_10K sample line(s), got $benchLineCount")
}
foreach ($k in $requiredBenchKeys) {
  if ($benchSamples[$k].Count -ne $benchLineCount) {
    $failures.Add("Sample count mismatch for '$k': got $($benchSamples[$k].Count), expected $benchLineCount")
  }
}
if ($historySamples.Count -ne $historyLineCount) {
  $failures.Add("Sample count mismatch for 'history_combined_ms': got $($historySamples.Count), expected $historyLineCount")
}

Write-Host ""
Write-Host "=== Performance Regression Summary (baseline: $($baseline.baseline_version)) ==="
Write-Host "Runner: $([Environment]::MachineName) | OS: $([Environment]::OSVersion.VersionString) | Cores: $([Environment]::ProcessorCount)"
Write-Host "SimpleWiki optional fixture: SKIPPED (not present in routine CI)"
Write-Host ""

$reportRows = @()
foreach ($k in $requiredBenchKeys) {
  $samples = [double[]]$benchSamples[$k].ToArray()
  $spec = $baseline.metrics.$k
  if ($null -eq $spec) {
    $failures.Add("Missing budget definition in baseline for '$k'")
    continue
  }
  if ($samples.Count -eq 0) {
    $failures.Add("No valid samples collected for '$k'")
    continue
  }
  $med = Get-Median $samples
  $max = [double]$spec.max_ms
  $baseMed = [double]$spec.baseline_median_ms
  $status = if ($med -le $max) { "PASS" } else { "FAIL" }
  if ($status -eq "FAIL") {
    $failures.Add("Metric '$k' exceeded budget: median $([math]::Round($med, 3)) ms > max $max ms (baseline $baseMed ms)")
  }
  $rawStr = ($samples | ForEach-Object { [string][math]::Round($_, 2) }) -join ", "
  Write-Host ("{0,-24} status={1,-4} median={2,7:F2} ms  budget={3,7:F2} ms  baseline={4,7:F2} ms  raw=[{5}]" -f $k, $status, $med, $max, $baseMed, $rawStr)
}

if ($historySamples.Count -gt 0) {
  $hArr = [double[]]$historySamples.ToArray()
  $hMed = Get-Median $hArr
  $hSpec = $baseline.metrics.history_combined_ms
  $hMax = [double]$hSpec.max_ms
  $hBase = [double]$hSpec.baseline_median_ms
  $hStatus = if ($hMed -lt $hMax) { "PASS" } else { "FAIL" }
  if ($hStatus -eq "FAIL") {
    $failures.Add("Metric 'history_combined_ms' exceeded strict budget: median $([math]::Round($hMed, 3)) ms >= max $hMax ms (baseline $hBase ms)")
  }
  $hRaw = ($hArr | ForEach-Object { [string][math]::Round($_, 3) }) -join ", "
  Write-Host ("{0,-24} status={1,-4} median={2,7:F3} ms  budget<{3,7:F3} ms  baseline={4,7:F3} ms  raw=[{5}]" -f "history_combined_ms", $hStatus, $hMed, $hMax, $hBase, $hRaw)
} else {
  $failures.Add("No valid samples collected for 'history_combined_ms'")
}

Write-Host ""
if ($failures.Count -gt 0) {
  Write-Host "PERF GATE RESULT: FAIL"
  foreach ($f in $failures) {
    Write-Host "  - $f"
  }
  exit 1
}

Write-Host "PERF GATE RESULT: PASS"
exit 0
