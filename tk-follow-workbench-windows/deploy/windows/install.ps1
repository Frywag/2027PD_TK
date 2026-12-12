# 把“后手跟款工作台”装成 Windows 主机上的后台服务：登录后自动启动、崩溃 5 秒内拉起、运行期间不让系统睡眠。
# 由「安装并启动.bat」调用；可以重复运行（改了 .env 或更新代码后再跑一次）。
# 对应 Mac 版的 deploy/mac/安装并启动.command：launchd 换成“启动”文件夹里的快捷方式 + run-service.ps1 看护进程。
$ErrorActionPreference = 'Continue'
$AppDir = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$RepoDir = Split-Path -Parent $AppDir
Set-Location $AppDir
$Host.UI.RawUI.WindowTitle = '后手跟款工作台 · 安装并启动'
# 本机请求不走系统代理（开着 Clash 之类时 127.0.0.1 也会被转发）
[System.Net.WebRequest]::DefaultWebProxy = New-Object System.Net.WebProxy
$Utf8 = New-Object System.Text.UTF8Encoding($false)
$EnvFile = Join-Path $AppDir '.env'
$ServiceName = '后手跟款工作台'

function Fail([string]$message) {
  Write-Host ''
  Write-Host "✗ $message" -ForegroundColor Red
  Write-Host ''
  Read-Host '按回车关闭' | Out-Null
  exit 1
}
function Warn([string]$message) { Write-Host "! $message" -ForegroundColor Yellow }
function Ok([string]$message) { Write-Host "✓ $message" -ForegroundColor Green }

function Get-EnvValue([string]$key) {
  if (-not (Test-Path $EnvFile)) { return '' }
  $text = [System.IO.File]::ReadAllText($EnvFile)
  $m = [regex]::Matches($text, "(?m)^$([regex]::Escape($key))=([^\r\n]*)")
  if ($m.Count -eq 0) { return '' }
  return $m[$m.Count - 1].Groups[1].Value.Trim()
}
function Set-EnvValue([string]$key, [string]$value) {
  $text = [System.IO.File]::ReadAllText($EnvFile)
  $pattern = "(?m)^$([regex]::Escape($key))=[^\r\n]*"
  $line = "$key=$value"
  if ([regex]::IsMatch($text, $pattern)) {
    $text = [regex]::Replace($text, $pattern, [System.Text.RegularExpressions.MatchEvaluator] { param($m) $line })
  } else {
    if ($text -and -not $text.EndsWith("`n")) { $text += "`n" }
    $text += "$line`n"
  }
  [System.IO.File]::WriteAllText($EnvFile, $text, $Utf8)
}

# 在这些目录里找文件（只往下找几层，找不到返回 $null）
function Find-First([string[]]$roots, [string[]]$names, [int]$depth = 5) {
  foreach ($root in $roots) {
    if (-not $root -or -not (Test-Path $root)) { continue }
    $hit = Get-ChildItem -Path $root -Recurse -Depth $depth -File -Include $names -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($hit) { return $hit.FullName }
  }
  return $null
}

# ---- 位置 ----
if ($AppDir -match 'OneDrive') {
  Warn "项目放在 OneDrive 同步的文件夹里（$AppDir）。数据库边写边被同步，可能损坏。建议把整个仓库挪到 C:\2027PD_TK 之类的位置再运行。"
}

# ---- Node.js ----
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { Fail '没有找到 Node.js。请先安装 Node.js 22.13 或更高版本（https://nodejs.org，选 LTS 的 Windows 安装包），装完重新双击本脚本。' }
$nodeVer = (& $node -p 'process.versions.node')
# 注意：Windows PowerShell 5.1 传给外部程序的参数里不能有双引号，JS 里用单引号（写成两个）
& $node -e 'const v=process.versions.node.split(''.'').map(Number); process.exit(v[0]>22||(v[0]===22&&v[1]>=13)?0:1)'
if ($LASTEXITCODE -ne 0) { Fail "Node.js 版本是 $nodeVer，需要 22.13 或更高（要用内置的 SQLite）。请到 https://nodejs.org 装新版。" }
Ok "Node.js $nodeVer"

# ---- .env 和邀请码 ----
if (-not (Test-Path $EnvFile)) {
  [System.IO.File]::WriteAllText($EnvFile, [System.IO.File]::ReadAllText((Join-Path $AppDir '.env.example')), $Utf8)
  Write-Host '已创建 .env。火山方舟 Key（ARK_API_KEYS）和大模型名还是空的，稍后填写。'
}
if (-not (Get-EnvValue 'ACCESS_TOKEN')) {
  $code = [string](Get-Random -Minimum 100000 -Maximum 1000000)
  Set-EnvValue 'ACCESS_TOKEN' $code
  Write-Host "已生成访问码（注册账号的邀请码）：$code"
}

# ---- Ego Lite 命令行（ego-browser）----
$egoDirs = @()
foreach ($base in @("$env:LOCALAPPDATA\Programs", $env:LOCALAPPDATA, $env:ProgramFiles, ${env:ProgramFiles(x86)}, $env:APPDATA)) {
  if ($base -and (Test-Path $base)) { $egoDirs += @(Get-ChildItem -Path $base -Directory -Filter '*ego*' -ErrorAction SilentlyContinue | ForEach-Object { $_.FullName }) }
}
$egoNames = @('ego-browser.exe', 'ego-browser.cmd', 'ego-browser.bat', 'ego-browser.ps1')
$egoCurrent = Get-EnvValue 'EGO_COMMAND'
$egoCmd = $null
if ($egoCurrent -and $egoCurrent -ne 'ego-browser' -and (Test-Path $egoCurrent)) { $egoCmd = $egoCurrent }
if (-not $egoCmd) { $egoCmd = (Get-Command ego-browser -ErrorAction SilentlyContinue | Select-Object -First 1).Source }
if (-not $egoCmd) { $egoCmd = Find-First (@("$env:USERPROFILE\.local\bin", "$env:APPDATA\npm") + $egoDirs) $egoNames }
if ($egoCmd) {
  if ($egoCmd -ne $egoCurrent) { Set-EnvValue 'EGO_COMMAND' $egoCmd }
  Ok "ego-browser：$egoCmd"
} else {
  Warn '没有找到 ego-browser 命令。服务能启动，但 Echotik 采集、以图搜款、素材整理用不了。请确认 Ego Lite 已安装并启用了命令行工具；'
  Warn '  找到它的位置后填进 .env 的 EGO_COMMAND（完整路径），再双击一次本脚本。'
}

# ---- Ego Lite 程序本身（自动唤起用）----
$appCurrent = Get-EnvValue 'EGO_APP_PATH'
if (-not ($appCurrent -and (Test-Path $appCurrent))) {
  $menus = @("$env:APPDATA\Microsoft\Windows\Start Menu\Programs", "$env:ProgramData\Microsoft\Windows\Start Menu\Programs", [Environment]::GetFolderPath('Desktop'), [Environment]::GetFolderPath('CommonDesktopDirectory'))
  $link = $null
  foreach ($m in $menus) {
    if (-not $m -or -not (Test-Path $m)) { continue }
    $link = Get-ChildItem -Path $m -Recurse -Depth 3 -Filter '*.lnk' -ErrorAction SilentlyContinue |
      Where-Object { $_.BaseName -match 'ego' -and $_.BaseName -notmatch 'uninstall|卸载' } | Select-Object -First 1
    if ($link) { break }
  }
  $appPath = $null
  if ($link) { $appPath = $link.FullName }
  if (-not $appPath) {
    foreach ($d in $egoDirs) {
      $exe = Get-ChildItem -Path $d -Recurse -Depth 3 -File -Filter '*.exe' -ErrorAction SilentlyContinue |
        Where-Object { $_.BaseName -match 'ego' -and $_.BaseName -notmatch 'ego-browser|uninst|setup|update|crash|helper' } | Select-Object -First 1
      if ($exe) { $appPath = $exe.FullName; break }
    }
  }
  if ($appPath) {
    Set-EnvValue 'EGO_APP_PATH' $appPath
    Ok "Ego Lite 程序：$appPath（没响应时自动唤起）"
  } else {
    Warn '没有找到 Ego Lite 的快捷方式或程序：Ego Lite 不响应时不能自动唤起（其他不受影响）。需要时把它的 exe 或快捷方式路径填进 .env 的 EGO_APP_PATH。'
  }
} else {
  Ok "Ego Lite 程序：$appCurrent"
}

# ---- Python（可选：Echotik 三步定价等 Python skill）----
$pyCurrent = Get-EnvValue 'PYTHON_BIN'
$pyPath = $null
if ($pyCurrent -and $pyCurrent -notin @('python', 'python3', 'py') -and (Test-Path $pyCurrent)) { $pyPath = $pyCurrent }
if (-not $pyPath) {
  # 微软商店的 python.exe 占位程序不能用：真跑一下，拿到真正的 python.exe 位置
  foreach ($cand in @(@('py', '-3'), @('python'), @('python3'))) {
    $pyCmd = Get-Command $cand[0] -ErrorAction SilentlyContinue
    if (-not $pyCmd) { continue }
    $extra = @(); if ($cand.Count -gt 1) { $extra = $cand[1..($cand.Count - 1)] }
    $out = & $pyCmd.Source @extra -c 'import sys; print(sys.executable)' 2>$null
    if ($LASTEXITCODE -eq 0 -and $out -and (Test-Path ([string]$out).Trim())) { $pyPath = ([string]$out).Trim(); break }
  }
}
if ($pyPath) {
  if ($pyPath -ne $pyCurrent) { Set-EnvValue 'PYTHON_BIN' $pyPath }
  Ok "Python：$pyPath"
} else {
  Warn '没有找到 Python。Echotik 三步定价（Python skill）用不了，其他功能不受影响。需要时到 https://www.python.org 装 Python 3（勾选 Add to PATH），再双击一次本脚本。'
}

# ---- 仓库里的数据文件（Git LFS）----
$lfsMark = Join-Path $RepoDir '产品自动化文件整理\1品牌设计语言\claude脚本\out\p5_brand_products.csv'
if (Test-Path $lfsMark) {
  $head = ''
  try { $bytes = [System.IO.File]::ReadAllBytes($lfsMark); $head = [System.Text.Encoding]::ASCII.GetString($bytes, 0, [Math]::Min(60, $bytes.Length)) } catch {}
  if ($head -match 'git-lfs') {
    $git = (Get-Command git -ErrorAction SilentlyContinue).Source
    $lfsOk = $false
    if ($git) { & $git -C $RepoDir lfs version *> $null; $lfsOk = ($LASTEXITCODE -eq 0) }
    if ($lfsOk) {
      Write-Host '→ 仓库里的数据文件还是 Git LFS 指针，正在 git lfs pull（不含图片，约 100 MB）…'
      & $git -C $RepoDir lfs install --local *> $null
      & $git -C $RepoDir lfs pull --exclude="*.jpg,*.jpeg,*.png,*.webp,*.mp4"
      if ($LASTEXITCODE -ne 0) { Warn 'git lfs pull 失败：「导入仓库里的 P5 结果」等按钮会用不了。网络好了再双击一次本脚本。' }
    } else {
      Warn '没有 git-lfs：仓库里的数据文件（P5 品牌商品、匹配结果、skill 压缩包）还只是指针，「导入仓库里的 P5 结果」会报错。'
      Warn '  装 Git for Windows（https://git-scm.com，自带 git-lfs）后再双击一次本脚本，会自动下载（不含图片，约 100 MB）。'
    }
  }
}

# ---- 防火墙：让同事从局域网打开 ----
$port = Get-EnvValue 'PORT'; if (-not $port) { $port = '4320' }
$ruleName = "TK Follow Workbench $port"
if (-not (Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue)) {
  Write-Host "→ 需要在 Windows 防火墙放行端口 $port（同事才能打开），接下来会弹出一次管理员确认…"
  $fwCmd = "New-NetFirewallRule -DisplayName '$ruleName' -Direction Inbound -Protocol TCP -LocalPort $port -Action Allow -Profile Domain,Private | Out-Null"
  try {
    Start-Process -FilePath 'powershell.exe' -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList @('-NoProfile', '-Command', $fwCmd) -ErrorAction Stop
  } catch {}
  if (Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue) { Ok "防火墙已放行端口 $port（专用 / 域网络）" }
  else { Warn "防火墙没有放行（取消了管理员确认？）。本机能用；同事打不开时再双击一次本脚本，在弹窗里点“是”。" }
}
$publicNets = @(Get-NetConnectionProfile -ErrorAction SilentlyContinue | Where-Object { $_.NetworkCategory -eq 'Public' })
if ($publicNets.Count) {
  Warn "当前网络「$($publicNets[0].Name)」是“公用网络”，同事连不进来。办公室网络请改成专用：设置 → 网络和 Internet → 这个网络的属性 → 网络配置文件选“专用”。"
}

# ---- 停掉旧的、装上开机自启、启动 ----
New-Item -ItemType Directory -Force -Path (Join-Path $AppDir 'logs'), (Join-Path $AppDir 'data') | Out-Null
& (Join-Path $PSScriptRoot 'stop-service.ps1')

$runner = Join-Path $PSScriptRoot 'run-service.ps1'
$runnerArgs = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$runner`""
$startup = [Environment]::GetFolderPath('Startup')
$shell = New-Object -ComObject WScript.Shell
$lnk = $shell.CreateShortcut((Join-Path $startup "$ServiceName.lnk"))
$lnk.TargetPath = (Get-Command powershell.exe).Source
$lnk.Arguments = $runnerArgs
$lnk.WorkingDirectory = $AppDir
$lnk.WindowStyle = 7
$lnk.Description = '后手跟款工作台后台服务（登录后自动启动）'
$lnk.Save()

Write-Host '正在启动…'
Start-Process -FilePath 'powershell.exe' -ArgumentList $runnerArgs -WorkingDirectory $AppDir -WindowStyle Hidden
$ok = $false; $lastErr = ''
for ($i = 0; $i -lt 40; $i++) {
  Start-Sleep -Seconds 1
  try {
    $r = Invoke-WebRequest -Uri "http://127.0.0.1:$port/api/health" -UseBasicParsing -TimeoutSec 3
    if ($r.StatusCode -eq 200) { $ok = $true; break }
  } catch { $lastErr = $_.Exception.Message }
}
if (-not $ok) {
  Write-Host ''; Write-Host '最近的日志：'
  $log = Join-Path $AppDir 'logs\server.log'
  if (Test-Path $log) { Get-Content $log -Tail 20 -Encoding UTF8 }
  Write-Host "  检查本机地址时的报错：$lastErr"
  Fail "服务没有起来。完整日志：$log"
}

$code = Get-EnvValue 'ACCESS_TOKEN'
Write-Host ''
Ok '后手跟款工作台已在后台运行，以后登录 Windows 会自动启动。'
Write-Host ''
Write-Host '本机打开：' -NoNewline; Write-Host "http://127.0.0.1:$port"
Write-Host '给同事的信息（同一个网络里，浏览器打开或用 deploy\windows\open-workbench.bat）：'
Write-Host "  主机名：$env:COMPUTERNAME"
$ips = @(Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object { $_.IPAddress -notmatch '^(127\.|169\.254\.)' } | ForEach-Object { $_.IPAddress })
foreach ($ip in $ips) { Write-Host "  地址：http://${ip}:$port" }
if ($code) { Write-Host "  邀请码（注册账号用）：$code" }
Write-Host ''
Write-Host '还需要你确认：'
Write-Host '  1. Ego Lite 已打开，并且在里面登录了 echotik.live（一个 Echotik 账号只能在一处登录）。'
Write-Host '  2. 让 Ego Lite 也开机自启：Win+R 输入 shell:startup 回车，把 Ego Lite 的快捷方式复制进去。'
Write-Host '  3. 电源设置里“合上盖子”不要选睡眠（服务运行时系统不会自己睡眠，但合盖仍会）。'
Write-Host ''
Read-Host '按回车关闭' | Out-Null
