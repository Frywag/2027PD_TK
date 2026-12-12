# 停掉后台服务并删掉开机自启。数据（data\）和 .env 不动，重新双击「安装并启动.bat」即可恢复。
# 由「停止并卸载.bat」调用。
$ErrorActionPreference = 'Continue'
$Host.UI.RawUI.WindowTitle = '后手跟款工作台 · 停止并卸载'
& (Join-Path $PSScriptRoot 'stop-service.ps1')
$lnk = Join-Path ([Environment]::GetFolderPath('Startup')) '后手跟款工作台.lnk'
if (Test-Path $lnk) { Remove-Item -Force $lnk; Write-Host "✓ 已删除开机自启（$lnk）" } else { Write-Host '没有找到开机自启的快捷方式（本来就没装，或已删除）' }
Write-Host '数据和 .env 都保留着。防火墙规则“TK Follow Workbench 端口号”也留着，不需要可以在“高级安全 Windows Defender 防火墙”里删。'
Read-Host '按回车关闭' | Out-Null
