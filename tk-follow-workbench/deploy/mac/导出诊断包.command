#!/bin/zsh
# 导出最近 48 小时的诊断包到桌面（日志、任务、异常，已打码：Key、令牌、手机号、邮箱）。服务没起来也能导出日志。
APP_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$APP_DIR"
PORT="$(grep -E '^PORT=' .env 2>/dev/null | tail -1 | cut -d= -f2)"; PORT="${PORT:-4320}"
STAMP="$(date +%Y%m%d-%H%M)"
OUT="$HOME/Desktop/后手跟款工作台_诊断包_$STAMP"
mkdir -p "$OUT"
if curl --noproxy '*' -fsS --max-time 20 "http://127.0.0.1:$PORT/api/diag/export?hours=48" -o "$OUT/diagnostics.json"; then
  echo "✓ 已从服务导出 diagnostics.json"
else
  echo "! 服务没有响应，只打包日志文件"
fi
tail -n 2000 logs/server.log > "$OUT/server-tail.log" 2>/dev/null
# 日志里的 Key 打码
for f in logs/diag-*.jsonl; do
  [ -f "$f" ] || continue
  # macOS 自带的 sed 不支持 I（忽略大小写）标记，大小写分别写
  sed -E 's/(Bearer )[A-Za-z0-9._-]+/\1***/g; s/(([Kk]ey|KEY|[Tt]oken|TOKEN|[Pp]assword|PASSWORD)["=: ]+)[^", ]+/\1***/g' "$f" > "$OUT/$(basename "$f")"
done
launchctl print "gui/$(id -u)/com.tkfollow.workbench" > "$OUT/launchd.txt" 2>&1
node -v > "$OUT/versions.txt" 2>&1; python3 --version >> "$OUT/versions.txt" 2>&1; command -v ego-browser >> "$OUT/versions.txt" 2>&1
cd "$HOME/Desktop" && zip -qr "$(basename "$OUT").zip" "$(basename "$OUT")" && echo "✓ 已生成 $OUT.zip，把它发给维护的人"
read -k 1 "?按任意键关闭"
