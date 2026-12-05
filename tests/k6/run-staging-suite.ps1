param(
  [ValidateSet("all", "web", "dashboard", "playback", "auth", "sse", "spike", "stress", "admin")]
  [string]$Suite = "all",
  [ValidateSet("smoke", "staging")]
  [string]$Mode = "staging",
  [string]$WebOrigin = "https://argusai-staging.duckdns.org",
  [string]$BaseUrl = "",
  [string]$OutDir = "artifacts/perf",
  [switch]$UseClipboard
)

$ErrorActionPreference = "Stop"

if (-not $BaseUrl) {
  $BaseUrl = "$($WebOrigin.TrimEnd('/'))/api/v1"
}

$env:Path = [System.Environment]::GetEnvironmentVariable("Path", "Machine") + ";" + [System.Environment]::GetEnvironmentVariable("Path", "User")
if (-not (Get-Command k6 -ErrorAction SilentlyContinue)) {
  throw "Chua tim thay k6 trong PATH. Hay cai bang: winget install k6 --source winget"
}

function Read-JwtFromClipboard {
  $clip = Get-Clipboard -Raw
  if ($null -eq $clip) { return "" }
  $t = $clip.Trim().Trim('"', "'")
  if ($t -match '^Bearer\s+(.+)$') {
    $t = $Matches[1].Trim()
  }
  return $t
}

function Test-IsJwt([string]$Token) {
  return ($Token.Length -ge 200) -and ($Token -match '^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$')
}

function Get-JwtRemainingMinutes([string]$Token) {
  try {
    $parts = $Token.Split('.')
    if ($parts.Length -lt 2) { return -1 }
    $b64 = $parts[1].Replace('-', '+').Replace('_', '/')
    switch ($b64.Length % 4) {
      2 { $b64 += '==' }
      3 { $b64 += '=' }
    }
    $json = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($b64))
    $payload = $json | ConvertFrom-Json
    if (-not $payload.exp) { return -1 }
    $nowUnix = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
    return [math]::Floor(([long]$payload.exp - $nowUnix) / 60)
  } catch {
    return -1
  }
}

$minRequiredMinutes = if ($Suite -eq "all" -and $Mode -eq "staging") { 15 } else { 5 }

$needsAuth = ($BaseUrl -like "https://*") -and ($Suite -ne "web")
if ($needsAuth -and -not $env:PERF_ACCESS_TOKEN) {
  $rawToken = ""
  if ($UseClipboard) {
    $rawToken = Read-JwtFromClipboard
    while ($true) {
      if (-not (Test-IsJwt $rawToken)) {
        Write-Host "Clipboard hien khong phai JWT token (dang co $($rawToken.Length) ky tu)." -ForegroundColor Yellow
      } else {
        $rem = Get-JwtRemainingMinutes $rawToken
        if ($rem -ge 0 -and $rem -lt $minRequiredMinutes) {
          Write-Host "Token Cognito hien chi con $rem phut (can >= $minRequiredMinutes phut de chay tron bo khong bi 401 giua chung)." -ForegroundColor Red
          Write-Host "Hay DANG XUAT roi DANG NHAP LAI tren $WebOrigin de lay token moi 60 phut!" -ForegroundColor Yellow
        } else {
          break
        }
      }
      Write-Host "Sau do mo Chrome Console (tab $WebOrigin) chay:" -ForegroundColor Cyan
      Write-Host "  copy(sessionStorage.getItem('camerai_access_token'))" -ForegroundColor White
      Read-Host "Copy xong thi quay lai day nhan ENTER (hoac Ctrl+C de huy)" | Out-Null
      $rawToken = Read-JwtFromClipboard
    }
  } else {
    Write-Host "Hay dang nhap $WebOrigin -> F12 -> Console -> chay:" -ForegroundColor Cyan
    Write-Host "  copy(sessionStorage.getItem('camerai_access_token'))" -ForegroundColor White
    $sec = Read-Host "Dan Access Token vao day (an ky tu) hoac nhan Enter de lay tu Clipboard" -AsSecureString
    $bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
    try {
      $rawToken = [System.Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr).Trim()
    } finally {
      [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
    }
    if (-not $rawToken) { $rawToken = Read-JwtFromClipboard }
    $rawToken = $rawToken.Trim('"', "'")
    if ($rawToken -match '^Bearer\s+(.+)$') { $rawToken = $Matches[1].Trim() }
    if (-not (Test-IsJwt $rawToken)) {
      throw "Chuoi vua nhap khong phai JWT token hop le ($($rawToken.Length) ky tu). Hay dung them -UseClipboard."
    }
  }
  $remOk = Get-JwtRemainingMinutes $rawToken
  $remText = if ($remOk -ge 0) { ", con ~$remOk phut su dung" } else { "" }
  Write-Host "==> Da nap JWT Access Token hop le ($($rawToken.Length) ky tu$remText, khong in ra man hinh)." -ForegroundColor Cyan
  $env:PERF_ACCESS_TOKEN = $rawToken
}

New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

$catalog = @{
  web       = @{ id = "PERF-WEB-001";      kind = "k6";   script = "tests/k6/staging-web-ssr.js" }
  dashboard = @{ id = "PERF-DASH-001";     kind = "k6";   script = "tests/k6/staging-dashboard-mix.js" }
  playback  = @{ id = "PERF-PLAYBACK-001"; kind = "k6";   script = "tests/k6/staging-playback-load.js" }
  auth      = @{ id = "PERF-AUTH-001";     kind = "k6";   script = "tests/k6/staging-auth-guard-load.js" }
  sse       = @{ id = "PERF-SSE-001";      kind = "node"; script = "tests/k6/staging-sse-concurrency.mjs" }
  spike     = @{ id = "PERF-SPIKE-001";    kind = "k6";   script = "tests/k6/staging-spike-test.js" }
  stress    = @{ id = "PERF-API-002";      kind = "k6";   script = "tests/k6/events-api-stress.js" }
  admin     = @{ id = "PERF-ADMIN-001";    kind = "k6";   script = "tests/k6/staging-admin-load.js" }
}

$runList = if ($Suite -eq "all") { @("web", "dashboard", "playback", "auth", "sse", "spike", "stress") } else { @($Suite) }

$env:WEB_ORIGIN = $WebOrigin
$env:BASE_URL = $BaseUrl
$env:PERF_MODE = $Mode

$stamp = (Get-Date).ToString("yyyyMMdd-HHmmss")
$results = @()

foreach ($key in $runList) {
  $item = $catalog[$key]
  $summaryPath = Join-Path $OutDir "k6-summary-$key-$Mode-$stamp.json"
  $rawPath = if ($item.kind -eq "k6") { Join-Path $OutDir "k6-raw-$key-$Mode-$stamp.json" } else { "(node-sse-json)" }

  Write-Host ""
  Write-Host "==================================================================" -ForegroundColor Magenta
  Write-Host "==> Dang chay $($item.id) ($key, mode=$Mode) -> $BaseUrl" -ForegroundColor Green
  Write-Host "==================================================================" -ForegroundColor Magenta

  if ($item.kind -eq "k6") {
    k6 run --summary-export $summaryPath --out "json=$rawPath" $item.script
    $code = $LASTEXITCODE
    if (Test-Path $summaryPath) {
      $obj = Get-Content $summaryPath -Raw | ConvertFrom-Json
      if ($obj.setup_data -and $obj.setup_data.PSObject.Properties["localToken"]) {
        $obj.setup_data.localToken = ""
        $obj | ConvertTo-Json -Depth 10 | Out-File -Encoding utf8 $summaryPath
      }
    }
  } else {
    $env:SSE_SUMMARY_PATH = $summaryPath
    node $item.script
    $code = $LASTEXITCODE
    Remove-Item Env:SSE_SUMMARY_PATH -ErrorAction SilentlyContinue
  }

  $results += [PSCustomObject]@{
    CaseId   = $item.id
    Suite    = $key
    ExitCode = $code
    Summary  = $summaryPath
    Raw      = $rawPath
  }
}

Write-Host ""
Write-Host "==================== TONG KET STAGING PERF SUITE ====================" -ForegroundColor Cyan
$results | Format-Table -AutoSize
$failed = ($results | Where-Object { $_.ExitCode -ne 0 }).Count
if ($failed -gt 0) {
  Write-Host "Luu y: Co $failed bai co exit code != 0 (99 = vuot nguong p95/error, dac biet binh thuong o stress/spike)." -ForegroundColor Yellow
}
exit 0
