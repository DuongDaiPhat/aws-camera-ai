<#
.SYNOPSIS
Chay bo kiem thu Browser UX, Media Reload & Notification UI tren AWS Staging (k6/browser + k6 HTTP).

.DESCRIPTION
Chay cac kich ban:
  - ui-cam    : PERF-UI-CAM-001   (Chromium: tai camera, idle 35ms polling audit, 5 chu ky chuyen tab -> reload Dashboard)
  - ui-pb     : PERF-UI-PB-001    (Chromium: Xem lai lich su camera, tai MP4 blob, 5 chu ky chuyen tab -> reload Playback)
  - ui-alert  : PERF-UI-ALERT-001 (Chromium: NotificationBell, NotificationInbox, EventDetailModal + anh S3, SSE + P0 polling)
  - media     : PERF-MEDIA-001    (k6 HTTP: debug-stream 35ms polling storm + playback MP4 clip download concurrency)
  - all       : Chay tuan tu tat ca 4 kich ban tren.

.EXAMPLE
.\tests\k6\run-browser-ux-staging.ps1 -Suite all -UseClipboard
#>
[CmdletBinding()]
param(
  [ValidateSet('all', 'ui-cam', 'ui-pb', 'ui-alert', 'media')]
  [string]$Suite = 'all',
  [string]$WebUrl = 'https://argusai-staging.duckdns.org',
  [string]$ApiBaseUrl = 'https://argusai-staging.duckdns.org/api/v1',
  [string]$PlaybackDate = '',
  [int]$SwitchCycles = 5,
  [switch]$UseClipboard,
  [string]$Token = '',
  [string]$OutDir = 'docs/test/PERF_STAGING_2026-12-05'
)

$ErrorActionPreference = 'Stop'

function Resolve-ChromeExecutable {
  $candidates = @(
    'C:\Program Files\Google\Chrome\Application\chrome.exe',
    'C:\Program Files (x86)\Google\Chrome\Application\chrome.exe',
    'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe',
    'C:\Program Files\Microsoft\Edge\Application\msedge.exe'
  )
  foreach ($p in $candidates) {
    if (Test-Path $p) { return $p }
  }
  return ''
}

function Get-JwtRemainingMinutes([string]$Jwt) {
  try {
    $parts = $Jwt.Split('.')
    if ($parts.Length -lt 2) { return -1 }
    $payload = $parts[1].Replace('-', '+').Replace('_', '/')
    while ($payload.Length % 4 -ne 0) { $payload += '=' }
    $json = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($payload))
    $obj = $json | ConvertFrom-Json
    if (-not $obj.exp) { return -1 }
    $expUtc = [DateTimeOffset]::FromUnixTimeSeconds([long]$obj.exp)
    return [math]::Round(($expUtc - [DateTimeOffset]::UtcNow).TotalMinutes, 1)
  } catch {
    return -1
  }
}

$activeToken = $Token
if ($UseClipboard) {
  $rawClip = Get-Clipboard -Raw -ErrorAction SilentlyContinue
  if ([string]::IsNullOrWhiteSpace($rawClip)) {
    throw 'Clipboard hien khong chua chuoi text token (co the bi anh chup man hinh ghi de). Hay chay lai copy(sessionStorage.getItem("camerai_access_token")) trong DevTools Console.'
  }
  $activeToken = $rawClip.Trim().Trim('"').Trim("'")
} elseif (-not $activeToken -and $env:PERF_ACCESS_TOKEN) {
  $activeToken = $env:PERF_ACCESS_TOKEN.Trim()
}

if (-not $activeToken) {
  throw 'Thieu Cognito Access Token. Hay copy sessionStorage.getItem("camerai_access_token") tren Staging va chay voi -UseClipboard.'
}

$remMin = Get-JwtRemainingMinutes $activeToken
if ($remMin -ge 0 -and $remMin -lt 5) {
  throw "Token chi con $remMin phut. Hay dang nhap lai tren Staging de lay token moi truoc khi chay."
}
Write-Host "Token hop le (con khoang $remMin phut)." -ForegroundColor Green

$chromePath = Resolve-ChromeExecutable
if (-not $chromePath) {
  throw 'Khong tim thay Chrome/Edge tren may Windows de chay k6/browser.'
}

if (-not (Test-Path $OutDir)) {
  New-Item -ItemType Directory -Path $OutDir -Force | Out-Null
}

$env:PERF_ACCESS_TOKEN = $activeToken
$env:WEB_URL = $WebUrl
$env:BASE_URL = $ApiBaseUrl
$env:K6_BROWSER_HEADLESS = 'true'
$env:K6_BROWSER_EXECUTABLE_PATH = $chromePath

function Merge-DetailsIntoSummary([string]$SummaryPath, [string]$RawOutput, [string]$MarkerPrefix) {
  if (-not (Test-Path $SummaryPath)) { return }
  $flat = $RawOutput -replace "\r?\n", ''
  $startTag = "===${MarkerPrefix}_DETAILS_START==="
  $endTag = "===${MarkerPrefix}_DETAILS_END==="
  $sIdx = $flat.IndexOf($startTag)
  $eIdx = $flat.IndexOf($endTag)
  if ($sIdx -lt 0 -or $eIdx -le $sIdx) { return }
  $inner = $flat.Substring($sIdx + $startTag.Length, $eIdx - ($sIdx + $startTag.Length)).Trim()
  # Unescape k6 logfmt console output (\n, \", \\ inside msg="...")
  $inner = $inner.Replace('\r\n', '').Replace('\n', '').Replace('\"', '"').Replace('\\', '\')
  $objStart = $inner.IndexOf('{')
  $objEnd = $inner.LastIndexOf('}')
  if ($objStart -ge 0 -and $objEnd -gt $objStart) {
    $inner = $inner.Substring($objStart, $objEnd - $objStart + 1)
  }
  try {
    $detailsObj = $inner | ConvertFrom-Json
    $summaryObj = Get-Content -Raw -Path $SummaryPath | ConvertFrom-Json
    $summaryObj.details = $detailsObj
    $outJson = ($summaryObj | ConvertTo-Json -Depth 15) + "`n"
    [System.IO.File]::WriteAllText($SummaryPath, $outJson, [System.Text.UTF8Encoding]::new($false))
    Write-Host "Da ghep chi tiet [$MarkerPrefix] vao $SummaryPath" -ForegroundColor Green
  } catch {
    Write-Warning "Khong the ghep details [$MarkerPrefix]: $($_.Exception.Message)"
  }
}

try {
  $suitesToRun = if ($Suite -eq 'all') { @('ui-cam', 'ui-pb', 'ui-alert', 'media') } else { @($Suite) }
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'

  foreach ($s in $suitesToRun) {
    Write-Host "`n================ CHAY SUITE: $s ================" -ForegroundColor Cyan
    if ($s -eq 'ui-cam') {
      $summaryPath = Join-Path $OutDir 'k6-summary-ui-camera-reload-staging.json'
      $env:SUMMARY_FILE = $summaryPath
      $env:SWITCH_CYCLES = [string]$SwitchCycles
      $out = (& k6 run tests/k6/staging-browser-camera-reload.js 2>&1 | Out-String)
      $code = $LASTEXITCODE
      Write-Host $out
      Merge-DetailsIntoSummary -SummaryPath $summaryPath -RawOutput $out -MarkerPrefix 'PERF_UI_CAM'
      Write-Host "Exit code [$s]: $code" -ForegroundColor Yellow
    } elseif ($s -eq 'ui-pb') {
      $summaryPath = Join-Path $OutDir 'k6-summary-ui-playback-reload-staging.json'
      $env:SUMMARY_FILE = $summaryPath
      $env:SWITCH_CYCLES = [string]$SwitchCycles
      $env:PLAYBACK_DATE = $PlaybackDate
      $out = (& k6 run tests/k6/staging-browser-playback-reload.js 2>&1 | Out-String)
      $code = $LASTEXITCODE
      Write-Host $out
      Merge-DetailsIntoSummary -SummaryPath $summaryPath -RawOutput $out -MarkerPrefix 'PERF_UI_PB'
      Write-Host "Exit code [$s]: $code" -ForegroundColor Yellow
    } elseif ($s -eq 'ui-alert') {
      $summaryPath = Join-Path $OutDir 'k6-summary-ui-alert-ux-staging.json'
      $env:SUMMARY_FILE = $summaryPath
      $out = (& k6 run tests/k6/staging-browser-alert-ui.js 2>&1 | Out-String)
      $code = $LASTEXITCODE
      Write-Host $out
      Merge-DetailsIntoSummary -SummaryPath $summaryPath -RawOutput $out -MarkerPrefix 'PERF_UI_ALERT'
      Write-Host "Exit code [$s]: $code" -ForegroundColor Yellow
    } elseif ($s -eq 'media') {
      $summaryPath = Join-Path $OutDir 'k6-summary-media-playback-staging.json'
      & k6 run --summary-export $summaryPath tests/k6/staging-media-playback-load.js
      Write-Host "Exit code [$s]: $LASTEXITCODE" -ForegroundColor Yellow
    }
  }
  $ErrorActionPreference = $prevEap
} finally {
  Remove-Item Env:\PERF_ACCESS_TOKEN -ErrorAction SilentlyContinue
  Remove-Item Env:\SUMMARY_FILE -ErrorAction SilentlyContinue
}

