param(
  [ValidateSet("smoke", "demo", "staging")]
  [string]$Mode = "staging",
  [string]$BaseUrl = "https://argusai-staging.duckdns.org/api/v1",
  [int]$TargetVUs = 0,
  [int]$HoldSeconds = 0,
  [int]$P95ThresholdMs = 0,
  [string]$OutDir = "artifacts/perf",
  [switch]$UseClipboard
)

$ErrorActionPreference = "Stop"

# Nap lai PATH de nhan k6 ngay trong PowerShell hien tai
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

if ($BaseUrl -like "https://*" -and -not $env:PERF_ACCESS_TOKEN) {
  $rawToken = ""
  if ($UseClipboard) {
    $rawToken = Read-JwtFromClipboard
    while (-not (Test-IsJwt $rawToken)) {
      Write-Host "Clipboard hien khong phai JWT token (dang co $($rawToken.Length) ky tu - co the ban vua copy lenh PowerShell)." -ForegroundColor Yellow
      Write-Host "Hay quay sang Chrome Console (tab argusai-staging.duckdns.org) chay:" -ForegroundColor Cyan
      Write-Host "  copy(sessionStorage.getItem('camerai_access_token'))" -ForegroundColor White
      Read-Host "Copy xong thi quay lai day nhan ENTER (hoac Ctrl+C de huy)" | Out-Null
      $rawToken = Read-JwtFromClipboard
    }
  } else {
    Write-Host "Chua thay bien moi truong PERF_ACCESS_TOKEN." -ForegroundColor Yellow
    Write-Host "Hay dang nhap https://argusai-staging.duckdns.org -> F12 -> Console -> chay:" -ForegroundColor Cyan
    Write-Host "  copy(sessionStorage.getItem('camerai_access_token'))" -ForegroundColor White
    $sec = Read-Host "Dan Access Token vao day (an ky tu) hoac nhan Enter de lay tu Clipboard" -AsSecureString
    $bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
    try {
      $rawToken = [System.Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr).Trim()
    } finally {
      [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
    }
    if (-not $rawToken) {
      $rawToken = Read-JwtFromClipboard
    }
    $rawToken = $rawToken.Trim('"', "'")
    if ($rawToken -match '^Bearer\s+(.+)$') {
      $rawToken = $Matches[1].Trim()
    }
    if (-not (Test-IsJwt $rawToken)) {
      throw "Chuoi vua nhap khong phai JWT token hop le ($($rawToken.Length) ky tu). Hay dung them co -UseClipboard."
    }
  }

  Write-Host "==> Da nap JWT Access Token hop le ($($rawToken.Length) ky tu, khong in ra man hinh)." -ForegroundColor Cyan
  $env:PERF_ACCESS_TOKEN = $rawToken
}

New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

$stamp = (Get-Date).ToString("yyyyMMdd-HHmmss")
$summaryPath = Join-Path $OutDir "k6-summary-api-$Mode-$stamp.json"
$rawPath = Join-Path $OutDir "k6-raw-api-$Mode-$stamp.json"

$env:BASE_URL = $BaseUrl
$env:PERF_MODE = $Mode

# Xoa bien cu de dung dung preset cua Mode, chi ghi de khi nguoi dung truyen tham so > 0
Remove-Item Env:TARGET_VUS -ErrorAction SilentlyContinue
Remove-Item Env:HOLD_SECONDS -ErrorAction SilentlyContinue
Remove-Item Env:P95_THRESHOLD_MS -ErrorAction SilentlyContinue

if ($TargetVUs -gt 0) { $env:TARGET_VUS = "$TargetVUs" }
if ($HoldSeconds -gt 0) { $env:HOLD_SECONDS = "$HoldSeconds" }
if ($P95ThresholdMs -gt 0) { $env:P95_THRESHOLD_MS = "$P95ThresholdMs" }

$vuLabel = if ($TargetVUs -gt 0) { "$TargetVUs" } else { "preset($Mode)" }
$holdLabel = if ($HoldSeconds -gt 0) { "${HoldSeconds}s" } else { "preset($Mode)" }

Write-Host "==> Chay PERF-API-001 (mode=$Mode, target=$BaseUrl, VUs=$vuLabel, hold=$holdLabel)" -ForegroundColor Green
k6 run --summary-export $summaryPath --out "json=$rawPath" tests/k6/events-api-load.js
$exitCode = $LASTEXITCODE

# Bao dam an localToken neu chay mode local
if (Test-Path $summaryPath) {
  $obj = Get-Content $summaryPath -Raw | ConvertFrom-Json
  if ($obj.setup_data -and $obj.setup_data.PSObject.Properties["localToken"]) {
    $obj.setup_data.localToken = ""
    $obj | ConvertTo-Json -Depth 10 | Out-File -Encoding utf8 $summaryPath
  }
}

Write-Host ""
if (Test-Path $summaryPath) {
  Write-Host "==> Da luu minh chung (khong chua token):" -ForegroundColor Green
  Write-Host "  Summary JSON : $summaryPath"
  Write-Host "  Raw JSON     : $rawPath"
} else {
  Write-Host "==> k6 ket thuc som truoc khi xuat summary (kiem tra loi phia tren)." -ForegroundColor Red
}
Write-Host "  Exit code    : $exitCode (0 = dat tat ca nguong, 99 = co nguong vuot)"
exit $exitCode
