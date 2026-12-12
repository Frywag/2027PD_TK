# 后台看护进程：起 node 服务，退出（崩溃、远程重启）5 秒后再起；运行期间不让系统睡眠。
# 由“启动”文件夹里的快捷方式在登录后隐藏运行（安装脚本建的），不用手动双击。
# 日志：logs\server.log（服务的输出）；停掉用「停止并卸载.bat」或再跑一次「安装并启动.bat」。
$ErrorActionPreference = 'Continue'
$AppDir = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
Set-Location $AppDir
New-Item -ItemType Directory -Force -Path (Join-Path $AppDir 'logs'), (Join-Path $AppDir 'data') | Out-Null
$Log = Join-Path $AppDir 'logs\server.log'
$PidFile = Join-Path $AppDir 'data\service.pid'
$Utf8 = New-Object System.Text.UTF8Encoding($false)
function Note([string]$text) { try { [System.IO.File]::AppendAllText($Log, "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') [run-service] $text`r`n", $Utf8) } catch {} }

# 同一个目录只跑一个看护进程
if (Test-Path $PidFile) {
  $old = [string](Get-Content $PidFile -ErrorAction SilentlyContinue | Select-Object -First 1)
  if ($old -match '^\d+$' -and [int]$old -ne $PID) {
    $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$old" -ErrorAction SilentlyContinue
    if ($proc -and $proc.CommandLine -match 'run-service\.ps1') { exit 0 }
  }
}
[System.IO.File]::WriteAllText($PidFile, [string]$PID, $Utf8)

# 不让系统自己睡眠（相当于 Mac 上的 caffeinate -is）：ES_CONTINUOUS | ES_SYSTEM_REQUIRED，这个进程活着就一直有效
try {
  Add-Type -Namespace TkFollow -Name Power -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint esFlags);' -ErrorAction Stop
  [void][TkFollow.Power]::SetThreadExecutionState([uint32]2147483649)  # 0x80000001
} catch { Note "设置不睡眠失败：$($_.Exception.Message)" }

$env:AGENT_SUPERVISED = '1'
while ($true) {
  $node = (Get-Command node -ErrorAction SilentlyContinue | Select-Object -First 1).Source
  if (-not $node) { Note '找不到 node（Node.js 没装或不在 PATH 里），60 秒后再试'; Start-Sleep -Seconds 60; continue }
  # 日志超过 20 MB 换一份（保留上一份 server.old.log）
  try {
    if ((Test-Path $Log) -and (Get-Item $Log).Length -gt 20MB) { Move-Item -Force $Log (Join-Path $AppDir 'logs\server.old.log') }
  } catch {}
  Note "启动服务（$node）"
  # 经 cmd.exe 起，好把 node 的输出原样（UTF-8）追加进日志；/s：去掉最外层引号，里面原样执行
  $line = "/d /s /c `"`"$node`" --disable-warning=ExperimentalWarning --env-file=.env src\server.mjs >> logs\server.log 2>&1`""
  $p = Start-Process -FilePath $env:ComSpec -ArgumentList $line -WorkingDirectory $AppDir -NoNewWindow -PassThru
  $null = $p.Handle
  $p.WaitForExit()
  Note "服务退出（代码 $($p.ExitCode)），5 秒后重新启动"
  Start-Sleep -Seconds 5
}
