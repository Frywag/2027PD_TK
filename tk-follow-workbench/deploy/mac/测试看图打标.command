#!/bin/zsh
# 看图打标测试：用仓库里带的 10 张真实商品图，按“只看图”和“标题优先（工作台的做法）”各问一遍 .env 里配的看图模型，
# 看标题定下的和模型补的各对了多少、每款问几个轴、多快。跑完自动打开报告（logs/vision-check-时间.html）。本地模型大约 1–3 分钟。
# 不用先启动工作台服务，也不会改工作台里的数据。
APP_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$APP_DIR"
fail() { echo; echo "✗ $1"; echo; read -k 1 "?按任意键关闭"; exit 1; }

command -v node >/dev/null 2>&1 || fail "没有找到 Node.js，先双击「安装并启动.command」按提示装好。"
[ -f .env ] || fail "没有找到 .env，先双击「安装并启动.command」，再按 docs/真机核对清单.md 第 3 节把模型填进 .env。"
[ -f scripts/vision-check/cases.json ] || fail "测试图片不在：先在仓库目录里 git pull 拉一下最新代码。"

node --disable-warning=ExperimentalWarning --env-file=.env scripts/vision-check.mjs --open
echo
echo "把上面“结果”到“结论”这一段（或者 logs 里刚生成的 vision-check-*.json）发回来即可。"
read -k 1 "?按任意键关闭"
