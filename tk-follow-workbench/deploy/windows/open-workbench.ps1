# 打开 Mac 主机上的后手跟款工作台（用这台电脑的默认浏览器）。
#   open-workbench.bat                 找到主机并打开
#   open-workbench.bat -CreateShortcut 在桌面建一个快捷方式
#   open-workbench.bat -Reset          重新填写主机地址
# 主机地址记在同目录的 host.txt，可以写多行（xxx.local 和 IP 都放，哪个通用哪个）。
param([switch]$CreateShortcut, [switch]$Reset)

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$hostFile = Join-Path $here 'host.txt'
$Host.UI.RawUI.WindowTitle = '后手跟款工作台'
$defaultPort = 4320

if ($CreateShortcut) {
  $desktop = [Environment]::GetFolderPath('Desktop')
  $shell = New-Object -ComObject WScript.Shell
  $link = $shell.CreateShortcut((Join-Path $desktop '后手跟款工作台.lnk'))
  $link.TargetPath = Join-Path $here 'open-workbench.bat'
  $link.WorkingDirectory = $here
  $link.WindowStyle = 7
  $link.IconLocation = "$env:SystemRoot\System32\shell32.dll,13"
  $link.Save()
  Write-Host '桌面上已经有“后手跟款工作台”了，以后双击它就行。'
  Start-Sleep -Seconds 2
  exit 0
}

if ($Reset -and (Test-Path $hostFile)) { Remove-Item $hostFile }

function Read-Hosts {
  if (-not (Test-Path $hostFile)) { return @() }
  return @(Get-Content $hostFile -Encoding UTF8 | ForEach-Object { $_.Trim() } | Where-Object { $_ -and -not $_.StartsWith('#') })
}

function Test-Workbench([string]$address) {
  if ($address -notmatch ':\d+$') { $address = "${address}:$defaultPort" }
  $base = "http://$address"
  try {
    $response = Invoke-WebRequest -Uri "$base/api/health" -UseBasicParsing -TimeoutSec 4
    # 状态 200 且内容里有本服务的名字才算找到，免得打开别的服务
    if ($response.StatusCode -eq 200 -and $response.Content -match 'tk-follow-workbench') { return $base }
  } catch {}
  return $null
}

while ($true) {
  $candidates = Read-Hosts
  if (-not $candidates.Count) {
    $answer = Read-Host '请输入 Mac 主机地址（例如 MacBook.local 或 192.168.0.20，端口默认 4320）'
    if ($answer) { Set-Content -Path $hostFile -Value $answer.Trim() -Encoding UTF8; continue }
  }
  foreach ($candidate in $candidates) {
    Write-Host "正在连接 $candidate ..."
    $base = Test-Workbench $candidate
    if ($base) {
      Start-Process "$base/"
      exit 0
    }
  }
  Write-Host ''
  Write-Host '连不上 Mac 主机。请确认：那台 Mac 开着、服务已安装（安装并启动.command）、和这台电脑在同一个网络。'
  $answer = Read-Host '回车重试；输入新的主机地址会加到最前面；输入 q 退出'
  if ($answer -eq 'q') { exit 1 }
  if ($answer) {
    $all = @($answer.Trim()) + (Read-Hosts | Where-Object { $_ -ne $answer.Trim() })
    Set-Content -Path $hostFile -Value $all -Encoding UTF8
  }
}
