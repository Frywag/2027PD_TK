#!/bin/zsh
# 把“后手跟款工作台”装成 Mac 的后台常驻服务：开机自启、崩溃 5 秒内拉起、运行期间不让系统休眠。
# 双击运行即可，可以重复运行（改了 .env 或更新代码后再跑一次）。
# 改编自 1688-inquiry-agent 的 deploy/mac/安装并启动.command（处理了真机上遇到过的坑）。
set -e
APP_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
LABEL="com.tkfollow.workbench"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
cd "$APP_DIR"

fail() { echo; echo "✗ $1"; echo; read -k 1 "?按任意键关闭"; exit 1; }

# macOS 不让后台服务读“桌面 / 文稿 / 下载”，装上也起不来
case "$APP_DIR" in
  "$HOME/Desktop"/*|"$HOME/Documents"/*|"$HOME/Downloads"/*)
    fail "项目现在放在「桌面 / 文稿 / 下载」里，后台服务读不了这些文件夹。
请把整个仓库挪到别处（例如 $HOME/2027PD_TK），然后在新位置再双击这个文件。"
    ;;
esac

command -v node >/dev/null 2>&1 || fail "没有找到 Node.js。请先安装 Node.js 22.13 或更高版本（https://nodejs.org）。"
NODE_VER="$(node -p 'process.versions.node')"
node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=13)?0:1)' || fail "Node.js 版本是 $NODE_VER，需要 22.13 或更高（要用内置的 SQLite）。"
command -v ego-browser >/dev/null 2>&1 || echo "! 没有找到 ego-browser 命令。服务能启动，但 Echotik 采集、以图搜款、素材整理用不了。请确认 Ego Lite 已安装并启用命令行工具。"
command -v python3 >/dev/null 2>&1 || echo "! 没有找到 python3。品牌官网采集和 Echotik 三步定价（Python skill）用不了，其他功能不受影响。"
LFS_MARK="$APP_DIR/../产品自动化文件整理/1品牌设计语言/claude脚本/out/p5_brand_products.csv"
if head -c 60 "$LFS_MARK" 2>/dev/null | grep -q "git-lfs"; then
  if command -v git >/dev/null 2>&1 && git -C "$APP_DIR/.." lfs version >/dev/null 2>&1; then
    echo "→ 仓库里的数据文件还是 Git LFS 指针，正在 git lfs pull（不含图片，约 100 MB）…"
    git -C "$APP_DIR/.." lfs install --local >/dev/null 2>&1
    git -C "$APP_DIR/.." lfs pull --exclude="*.jpg,*.jpeg,*.png,*.webp,*.mp4" || echo "! git lfs pull 失败：「导入仓库里的 P5 结果」等按钮会用不了。网络好了再双击一次本脚本"
  else
    echo "! 没有装 git-lfs：仓库里的数据文件（P5 品牌商品、匹配结果、skill 压缩包）还只是指针，"
    echo "  「导入仓库里的 P5 结果」会报错。装法：brew install git-lfs（没有 Homebrew 就到 https://git-lfs.com 下载），"
    echo "  装好后再双击一次本脚本，会自动下载（不含图片，约 100 MB）。"
  fi
fi

if [ ! -f .env ]; then
  cp .env.example .env
  echo "已创建 .env。火山方舟 Key（ARK_API_KEYS）和大模型名还是空的，稍后填写。"
fi
if grep -q '^ACCESS_TOKEN=$' .env; then
  CODE="$(node -e 'console.log(String(require("crypto").randomInt(100000, 999999)))')"
  sed -i '' "s/^ACCESS_TOKEN=$/ACCESS_TOKEN=$CODE/" .env
  echo "已生成访问码（注册账号的邀请码）：$CODE"
fi

# 后台服务不读 .zshrc / nvm / conda：把 node、ego-browser、python3 的完整位置写进服务的 PATH
NODE_BIN="$(command -v node)"
SERVICE_PATH="$(dirname "$NODE_BIN")"
EGO_BIN="$(command -v ego-browser 2>/dev/null || true)"
[ -n "$EGO_BIN" ] && SERVICE_PATH="$SERVICE_PATH:$(dirname "$EGO_BIN")"
PY_BIN="$(command -v python3 2>/dev/null || true)"
[ -n "$PY_BIN" ] && SERVICE_PATH="$SERVICE_PATH:$(dirname "$PY_BIN")"
SERVICE_PATH="$SERVICE_PATH:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

PORT="$(grep -E '^PORT=' .env | tail -1 | cut -d= -f2)"; PORT="${PORT:-4320}"
mkdir -p logs data "$HOME/Library/LaunchAgents"

cat > "$PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>WorkingDirectory</key><string>$APP_DIR</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/bin/caffeinate</string>
    <string>-is</string>
    <string>$NODE_BIN</string>
    <string>--disable-warning=ExperimentalWarning</string>
    <string>--env-file=.env</string>
    <string>src/server.mjs</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>AGENT_SUPERVISED</key><string>1</string>
    <key>PATH</key><string>$SERVICE_PATH</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>5</integer>
  <key>ProcessType</key><string>Interactive</string>
  <key>StandardOutPath</key><string>$APP_DIR/logs/server.log</string>
  <key>StandardErrorPath</key><string>$APP_DIR/logs/server.log</string>
</dict>
</plist>
PLIST
plutil -lint "$PLIST" >/dev/null || fail "生成的启动配置有问题：$PLIST"

DOMAIN="gui/$(id -u)"
# 卸载旧的是异步的：没等它真正消失就装新的，会报 “Bootstrap failed: 5”
launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
for i in {1..20}; do
  launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1 || break
  sleep 0.5
done
launchctl enable "$DOMAIN/$LABEL" 2>/dev/null || true
LOADED=""
for i in {1..5}; do
  if ERR="$(launchctl bootstrap "$DOMAIN" "$PLIST" 2>&1)"; then LOADED=1; break; fi
  if launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1; then
    launchctl kickstart -k "$DOMAIN/$LABEL" >/dev/null 2>&1 && { LOADED=1; break; }
  fi
  sleep 1
done
[ -n "$LOADED" ] || fail "没能装成后台服务：$ERR
可以先在终端里运行 npm start 临时使用，并把这段文字发给维护的人。"

echo "正在启动…"
# --noproxy：终端里开了代理（Clash、Surge 等）时，curl 会把本机请求也发给代理
OK=""
for i in {1..40}; do
  if CURL_ERR="$(curl --noproxy '*' -fsS --max-time 3 "http://127.0.0.1:$PORT/api/health" 2>&1 >/dev/null)"; then OK=1; break; fi
  sleep 1
done
if [ -z "$OK" ]; then
  echo; echo "最近的日志："; tail -n 20 "$APP_DIR/logs/server.log" 2>/dev/null
  STATE="$(launchctl print "$DOMAIN/$LABEL" 2>/dev/null | grep -E "^[[:space:]]*state =" | head -1 | sed 's/^ *//')"
  echo "  后台服务：${STATE:-没有找到}"
  echo "  检查本机地址时的报错：${CURL_ERR:-无}"
  fail "服务没有起来。完整日志：$APP_DIR/logs/server.log"
fi

NAME="$(scutil --get LocalHostName 2>/dev/null)"
CODE="$(grep -E '^ACCESS_TOKEN=' .env | tail -1 | cut -d= -f2)"
echo
echo "✓ 后手跟款工作台已在后台运行，开机会自动启动。"
echo
echo "给 Windows / 其他电脑同事的信息："
[ -n "$NAME" ] && echo "  主机地址：$NAME.local"
for IP in $(ifconfig | awk '/inet / && $2 != "127.0.0.1" {print $2}'); do echo "  备用地址：$IP"; done
echo "  端口：$PORT"
[ -n "$CODE" ] && echo "  邀请码（注册账号用）：$CODE"
echo
echo "还需要你确认："
echo "  1. Ego Lite 已打开，并且在里面登录了 echotik.live（一个 Echotik 账号只能在一处登录）。"
echo "  2. 系统设置 → 通用 → 登录项里加上 Ego Lite，重启后它也会自己打开。"
echo "  3. .env 里填好 ARK_API_KEYS（Seedream 溶图）和 LLM_MODEL / VLM_MODEL（文案、看图打标），再双击本文件一次。"
echo "  4. 想先看已有成果：在终端运行  cd \"$APP_DIR\" && npm run import:existing"
echo
open "http://127.0.0.1:$PORT/host.html"
read -k 1 "?按任意键关闭"
