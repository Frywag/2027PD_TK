# 导出最近 48 小时的诊断包到桌面（日志、任务、异常，已打码：Key、令牌、手机号、邮箱）。服务没起来也能导出日志。
# 由「导出诊断包.bat」调用。
$ErrorActionPreference = 'Continue'
$AppDir = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
Set-Location $AppDir
$Host.UI.RawUI.WindowTitle = '后手跟款工作台 · 导出诊断包'
[System.Net.WebRequest]::DefaultWebProxy = New-Object System.Net.WebProxy
$Utf8 = New-Object System.Text.UTF8Encoding($false)
$port = '4320'
if (Test-Path .env) {
  $m = Select-String -Path .env -Pattern '^PORT=(\d+)' -Encoding UTF8 | Select-Object -Last 1
  if ($m) { $port = $m.Matches[0].Groups[1].Value }
}
$stamp = Get-Date -Format 'yyyyMMdd-HHmm'
$desktop = [Environment]::GetFolderPath('Desktop')
$out = Join-Path $desktop "后手跟款工作台_诊断包_$stamp"
New-Item -ItemType Directory -Force -Path $out | Out-Null

try {
  Invoke-WebRequest -Uri "http://127.0.0.1:$port/api/diag/export?hours=48" -UseBasicParsing -TimeoutSec 20 -OutFile (Join-Path $out 'diagnostics.json')
  Write-Host '✓ 已从服务导出 diagnostics.json'
} catch { Write-Host '! 服务没有响应，只打包日志文件' -ForegroundColor Yellow }

# 日志里的 Key、令牌打码
function Mask([string]$text) {
  $text = [regex]::Replace($text, '(Bearer )[A-Za-z0-9._-]+', '$1***')
  $text = [regex]::Replace($text, '((key|token|password|secret)["=: ]+)[^", ]+', '$1***', 'IgnoreCase')
  return $text
}
if (Test-Path 'logs\server.log') {
  $tail = (Get-Content 'logs\server.log' -Tail 2000 -Encoding UTF8) -join "`r`n"
  [System.IO.File]::WriteAllText((Join-Path $out 'server-tail.log'), (Mask $tail), $Utf8)
}
Get-ChildItem 'logs' -Filter 'diag-*.jsonl' -ErrorAction SilentlyContinue | ForEach-Object {
  [System.IO.File]::WriteAllText((Join-Path $out $_.Name), (Mask ([System.IO.File]::ReadAllText($_.FullName))), $Utf8)
}

# 版本和服务状态
$lines = @()
$lines += "Windows: $([Environment]::OSVersion.VersionString)"
$lines += "node: $(& node -v 2>$null)"
$py = 'python'
$m = if (Test-Path .env) { Select-String -Path .env -Pattern '^PYTHON_BIN=(.+)$' -Encoding UTF8 | Select-Object -Last 1 }
if ($m) { $py = $m.Matches[0].Groups[1].Value.Trim() }
$lines += "python ($py): $(& $py --version 2>&1)"
$ego = 'ego-browser'
$m = if (Test-Path .env) { Select-String -Path .env -Pattern '^EGO_COMMAND=(.+)$' -Encoding UTF8 | Select-Object -Last 1 }
if ($m) { $ego = $m.Matches[0].Groups[1].Value.Trim() }
$lines += "EGO_COMMAND: $ego  存在: $([bool](Test-Path $ego) -or [bool](Get-Command $ego -ErrorAction SilentlyContinue))"
$pidFile = 'data\service.pid'
if (Test-Path $pidFile) {
  $svc = [string](Get-Content $pidFile | Select-Object -First 1)
  $alive = Get-Process -Id $svc -ErrorAction SilentlyContinue
  $lines += "看护进程 PID $svc：$(if ($alive) { '在运行' } else { '不在了' })"
} else { $lines += '看护进程：没有 PID 文件（没装成后台服务，或已停止）' }
$lnk = Join-Path ([Environment]::GetFolderPath('Startup')) '后手跟款工作台.lnk'
$lines += "开机自启快捷方式：$(if (Test-Path $lnk) { '有' } else { '没有' })"
[System.IO.File]::WriteAllText((Join-Path $out 'versions.txt'), ($lines -join "`r`n"), $Utf8)

$zip = "$out.zip"
if (Test-Path $zip) { Remove-Item -Force $zip }
Compress-Archive -Path $out -DestinationPath $zip
Write-Host "✓ 已生成 $zip，把它发给维护的人"
Read-Host '按回车关闭' | Out-Null
