# 看图打标测试：用仓库里带的 10 张真实商品图，按“只看图”和“标题优先（工作台的做法）”各问一遍 .env 里配的看图模型，
# 看标题定下的和模型补的各对了多少、每款问几个轴、多快。跑完自动打开报告（logs\vision-check-时间.html）。本地模型大约 1–3 分钟。
# 不用先启动工作台服务，也不会改工作台里的数据。由「测试看图打标.bat」调用。
$ErrorActionPreference = 'Continue'
$AppDir = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
Set-Location $AppDir
$Host.UI.RawUI.WindowTitle = '后手跟款工作台 · 测试看图打标'
function Fail([string]$message) { Write-Host ''; Write-Host "✗ $message" -ForegroundColor Red; Write-Host ''; Read-Host '按回车关闭' | Out-Null; exit 1 }

if (-not (Get-Command node -ErrorAction SilentlyContinue)) { Fail '没有找到 Node.js，先双击「安装并启动.bat」按提示装好。' }
if (-not (Test-Path .env)) { Fail '没有找到 .env，先双击「安装并启动.bat」，再按 docs\真机核对清单.md 第 3 节把模型填进 .env。' }
if (-not (Test-Path 'scripts\vision-check\cases.json')) { Fail '测试图片不在：先在仓库目录里 git pull 拉一下最新代码。' }

& node --disable-warning=ExperimentalWarning --env-file=.env scripts/vision-check.mjs --open
Write-Host ''
Write-Host '把上面“结果”到“结论”这一段（或者 logs 里刚生成的 vision-check-*.json）发回来即可。'
Read-Host '按回车关闭' | Out-Null
