#!/bin/zsh
# 停掉后台服务并删掉开机自启。数据（data/）和 .env 不动，重新双击「安装并启动.command」即可恢复。
LABEL="com.tkfollow.workbench"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null && echo "✓ 已停止服务" || echo "服务本来就没在运行"
[ -f "$PLIST" ] && /bin/rm -f "$PLIST" && echo "✓ 已删除开机自启配置 $PLIST"
echo "数据和 .env 都保留着。"
read -k 1 "?按任意键关闭"
