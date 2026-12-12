# 停掉这个目录的后台服务（看护进程 + 它起的 node），返回停掉了几个。安装和卸载脚本都会调它。
$ErrorActionPreference = 'Continue'
$AppDir = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$PidFile = Join-Path $AppDir 'data\service.pid'
$runner = Join-Path $PSScriptRoot 'run-service.ps1'
$ids = @()
if (Test-Path $PidFile) {
  $old = [string](Get-Content $PidFile -ErrorAction SilentlyContinue | Select-Object -First 1)
  if ($old -match '^\d+$') { $ids += [int]$old }
}
# PID 文件丢了也能找到：命令行里带着本目录 run-service.ps1 的 PowerShell
$ids += @(Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -ErrorAction SilentlyContinue |
  Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf($runner, [StringComparison]::OrdinalIgnoreCase) -ge 0 } |
  ForEach-Object { [int]$_.ProcessId })
$stopped = 0
foreach ($id in ($ids | Sort-Object -Unique)) {
  if ($id -eq $PID) { continue }
  $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$id" -ErrorAction SilentlyContinue
  if (-not $proc -or $proc.CommandLine -notmatch 'run-service\.ps1') { continue }
  # /T：连同 cmd.exe、node 以及 node 起的 ego-browser 一起结束
  & taskkill.exe /PID $id /T /F *> $null
  $stopped += 1
}
if (Test-Path $PidFile) { Remove-Item -Force $PidFile -ErrorAction SilentlyContinue }
if ($stopped) {
  Write-Host "✓ 已停止正在运行的服务"
  Start-Sleep -Seconds 2
}
