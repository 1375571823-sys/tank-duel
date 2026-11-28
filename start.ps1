# 坦克对决 · Windows 一键启动（服务端 + 公网隧道）
# 用法：右键「使用 PowerShell 运行」，或在终端里  ./start.ps1
# 想换端口：$env:PORT=8080; ./start.ps1
# 想换固定域名：$env:FIXED_HOST=your.domain; ./start.ps1

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $here

$port = if ($env:PORT) { [int]$env:PORT } else { 3000 }
$fixedHost = if ($env:FIXED_HOST) { $env:FIXED_HOST } else { 'whiimy.dpdns.org' }

$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) {
  $cands = @(
    (Join-Path $env:USERPROFILE '.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'),
    (Join-Path $env:ProgramFiles 'nodejs\node.exe'),
    (Join-Path ${env:ProgramFiles(x86)} 'nodejs\node.exe'),
    (Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe')
  )
  foreach ($c in $cands) { if ($c -and (Test-Path $c)) { $node = $c; break } }
}
if (-not $node) { Write-Host '找不到 node，请先安装 Node 18+：https://nodejs.org/' -ForegroundColor Red; exit 1 }

function Test-Up {
  param([int]$p)
  try { $r = Invoke-WebRequest -UseBasicParsing "http://127.0.0.1:$p/healthz" -TimeoutSec 2; return $r.StatusCode -eq 200 } catch { return $false }
}

if (Test-Up $port) {
  Write-Host "服务端已在运行：http://127.0.0.1:$port" -ForegroundColor Green
} else {
  Write-Host "启动服务端（端口 $port）…" -ForegroundColor Cyan
  Start-Process -FilePath $node -ArgumentList 'server.js' -WorkingDirectory $here `
    -RedirectStandardOutput (Join-Path $here 'srv.out.log') `
    -RedirectStandardError  (Join-Path $here 'srv.err.log') -WindowStyle Hidden
  $ok = $false
  for ($i = 0; $i -lt 20; $i++) { Start-Sleep -Milliseconds 300; if (Test-Up $port) { $ok = $true; break } }
  if (-not $ok) { Write-Host '服务端启动失败，看 srv.err.log' -ForegroundColor Red; exit 1 }
  Write-Host "服务端就绪：http://127.0.0.1:$port" -ForegroundColor Green
}

# ---- 公网隧道：优先固定域名（bin\.cf-tunnel-token 由 deploy/cf-dns.js 生成）----
$tokFile = Join-Path $here 'bin\.cf-tunnel-token'
$cfExe   = Join-Path $here 'bin\cloudflared.exe'

if (Test-Path $tokFile) {
  if (-not (Test-Path $cfExe)) {
    Write-Host '缺少 bin\cloudflared.exe，先跑一次 node tunnel.js 让它下载' -ForegroundColor Red
    exit 1
  }
  $running = Get-CimInstance Win32_Process | Where-Object { $_.Name -like 'cloudflared*' -and $_.CommandLine -like '*run*--token*' }
  if ($running) {
    Write-Host "固定域名隧道已在运行：https://$fixedHost" -ForegroundColor Green
  } else {
    Write-Host '启动固定域名隧道 …' -ForegroundColor Cyan
    $tok = (Get-Content $tokFile -Raw).Trim()
    Start-Process -FilePath $cfExe -ArgumentList @('tunnel','--no-autoupdate','run','--token',$tok) `
      -WorkingDirectory $here -RedirectStandardOutput (Join-Path $here 'bin\cf-run.log') `
      -RedirectStandardError (Join-Path $here 'bin\cf-err.log') -WindowStyle Hidden
    Start-Sleep -Seconds 4
  }
  try {
    $r = Invoke-WebRequest -UseBasicParsing "https://$fixedHost/healthz" -TimeoutSec 12
    if ($r.StatusCode -eq 200) { Write-Host "公网就绪：https://$fixedHost" -ForegroundColor Green }
    else { Write-Host "固定域名返回 $($r.StatusCode)，看 bin\cf-run.log" -ForegroundColor Yellow }
  } catch {
    Write-Host "固定域名暂时不可用（DNS 传播/隧道重连中），稍等再刷新 https://$fixedHost" -ForegroundColor Yellow
  }
} else {
  Write-Host '没有固定域名 token，改用临时隧道（每次链接都会变）…' -ForegroundColor Cyan
  $env:PORT = "$port"
  & $node tunnel.js
}