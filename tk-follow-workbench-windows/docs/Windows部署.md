# Windows 主机部署

这台 Windows 电脑当主机：工作台服务、数据库、Ego Lite（Echotik 采集、以图搜款、素材）都在这台上，团队其他人用浏览器打开它的地址。和 Mac 版功能一样，只是安装方式换成了 Windows 的。

## 1. 先装好这些

| 要装的 | 哪里下 | 说明 |
|---|---|---|
| Node.js 22.13 或更高 | https://nodejs.org（LTS，Windows Installer .msi） | 必须。装完新开的窗口里 `node -v` 能看到版本 |
| Git for Windows | https://git-scm.com | 必须。自带 git-lfs，用来拉仓库和数据文件 |
| Ego Lite（Windows 版） | Ego Lite 官网的 Windows 安装包 | 必须（Echotik 相关功能）。装好后**启用命令行工具**（`ego-browser`），在 Ego Lite 里登录 echotik.live |
| Python 3 | https://www.python.org（安装时勾选 Add python.exe to PATH） | 可选，只有“Echotik 三步定价（Python）”要用 |

不用 `npm install`，服务没有第三方依赖。

## 2. 拉仓库

在想放的位置（建议 `C:\`，**不要**放在 OneDrive 同步的“桌面 / 文档”里，数据库边写边同步会坏）打开“命令提示符”：

```bat
cd /d C:\
git clone https://github.com/Frywag/2027PD_TK.git
cd 2027PD_TK
git lfs install
git lfs pull --exclude="*.jpg,*.jpeg,*.png,*.webp,*.mp4"
```

仓库是私有的，第一次 clone 会弹 GitHub 登录。`git lfs pull` 拉数据文件（约 100 MB），没拉也行，安装脚本会再试一次。

## 3. 安装并启动

双击 `tk-follow-workbench-windows\deploy\windows\安装并启动.bat`。它会：

1. 检查 Node.js 版本。
2. 第一次运行时从 `.env.example` 生成 `.env`，并生成 6 位邀请码（`ACCESS_TOKEN`）。
3. 找到 `ego-browser` 命令、Ego Lite 程序（开始菜单快捷方式）、Python 的完整位置，写进 `.env` 的 `EGO_COMMAND`、`EGO_APP_PATH`、`PYTHON_BIN`。找不到会提示，填好后再双击一次。
4. 仓库数据文件还是 Git LFS 指针时，自动 `git lfs pull`。
5. 在 Windows 防火墙放行端口 4320（弹一次管理员确认，点“是”）。网络是“公用网络”时会提示改成“专用”，否则别人连不进来。
6. 在“启动”文件夹放一个隐藏运行的快捷方式（以后登录 Windows 自动启动），然后马上启动服务、等它起来。
7. 打印本机地址、给同事的局域网地址和邀请码。

可以重复双击：改了 `.env`、`git pull` 了新代码，都再双击一次（会先停掉旧的再起）。

然后用记事本打开 `tk-follow-workbench-windows\.env`，填 `ARK_API_KEYS`（Seedream 溶图）和 `LLM_API_KEY`（局域网 4090 主机上 Strata 的 Key，在 4090 上运行 `strata launch --show-key --preset "4090-LAN-2x-128K"` 获取；地址和模型已经默认填好，这台主机要和 4090 在同一个局域网），保存后再双击一次安装脚本，再跑一次 `node --env-file=.env scripts/llm-probe.mjs` 核对。浏览器打开 `http://127.0.0.1:4320`，第一个注册的账号是管理员。

## 4. 日常

- 服务在后台跑，没有窗口。看状态：网页的“主机”页；看日志：`logs\server.log`。
- 服务崩溃或在主机页点“远程重启”，5 秒后自动起来；运行期间系统不会自己睡眠（合上笔记本盖子仍会睡，电源设置里改）。
- Ego Lite 要一直开着并登录 echotik.live。让它开机自启：Win+R 输入 `shell:startup`，把 Ego Lite 的快捷方式复制进去。它没响应时服务会自动唤起一次（5 分钟内最多一次）。
- 其他人：浏览器直接打开安装脚本打印的 `http://主机IP:4320`；或者拷走 `deploy\windows\open-workbench.bat` 和 `open-workbench.ps1`，双击（第一次问主机地址，加 `-CreateShortcut` 建桌面快捷方式）。
- 建议在路由器上给这台主机固定 IP。

| 脚本（都在 `deploy\windows\`） | 做什么 |
|---|---|
| `安装并启动.bat` | 安装 / 更新后重启 |
| `停止并卸载.bat` | 停掉服务、删掉开机自启；数据和 `.env` 不动 |
| `导出诊断包.bat` | 把最近 48 小时的日志、任务、异常（已打码）打包到桌面，发给维护的人 |
| `测试看图打标.bat` | 用仓库里的 10 张商品图测 `.env` 里配的看图模型（不用开服务） |

## 5. 常见问题

- **提示找不到 ego-browser**：先在 Ego Lite 里启用命令行工具；还找不到就在资源管理器里搜 `ego-browser`，把完整路径（`.exe` / `.cmd` / `.ps1` 都行）填进 `.env` 的 `EGO_COMMAND=`，再双击安装脚本。
- **Ego 相关任务报错**：在仓库的 `tk-follow-workbench-windows` 目录打开命令提示符，跑 `node --env-file=.env scripts/echotik-probe.mjs --range 7`，把输出发回来。Windows 版 Ego Lite 的命令行在开发环境里没法试，第一次跑有报错是预期内的，按输出改。
- **同事打不开**：主机上 `http://127.0.0.1:4320` 能开、别的电脑打不开，基本是防火墙或“公用网络”，再双击安装脚本看提示。
- **服务没起来**：安装脚本会打出最后 20 行日志；完整的在 `logs\server.log`。常见是 `.env` 里填错（比如 `PORT` 被占用）。
- **看图打标报图片格式不支持**：Windows 用系统自带的图像组件（WIC）把图转成 JPEG。WebP 一般自带；AVIF 要在微软商店装“AV1 Video Extension”。
- **杀毒软件拦截**：安装脚本和看护进程都是 PowerShell 脚本（`-ExecutionPolicy Bypass` 只对这次运行生效，不改系统设置）。被拦就把仓库目录加进白名单。

## 6. 和 Mac 版的差别（改了什么）

`tk-follow-workbench-windows` 从 `tk-follow-workbench`（Mac 版）原样复制，只改了下面这些。Mac 版目录没动；两个目录的 `data/`、`.env` 各自独立。

| 改动 | 为什么 |
|---|---|
| 新增 `src/lib/spawn-cli.mjs`；`ego-adapter.mjs`、`python-runner.mjs`、`scripts/echotik-probe.mjs` 改用它起命令 | Windows 上命令行工具常是 `.cmd` / `.ps1` 包装，Node 直接起不了；超时停进程时要连子进程一起结束（`taskkill /T`） |
| `fetch-image.mjs`：Windows 用 PowerShell + 系统 WIC 转 JPEG、缩图 | Mac 用自带的 `sips`。本地看图模型不认 WebP，不转的话 TikTok 图片打不了标；参考图也要压缩 |
| `monitor.mjs` + `config.mjs`：Ego Lite 没响应时按 `.env` 的 `EGO_APP_PATH` 唤起；Python 默认 `python` | Mac 用 `open -a "Ego Lite"`；Windows 没有按应用名打开的命令 |
| `deploy/mac/*.command` → `deploy/windows/*.bat` + `*.ps1` | launchd 换成“启动”文件夹快捷方式 + `run-service.ps1` 看护进程（崩溃重启、不睡眠），加了防火墙放行 |
| `.gitattributes`：文本文件在 Windows 上也保持 LF，`.ps1` / `.bat` 用 CRLF | Git for Windows 默认把 LF 转成 CRLF，按行解析的文件会多出 `\r` |
| `.env.example`、README、页面和报错里的“Mac 主机”字样 | 改成 Windows / 主机 |
| `scripts/vision-check.mjs`：Windows 上跑完也自动打开报告 | Mac 用 `open` |
| 测试：假 `ego-browser` 在 Windows 上写成 `.cmd`；新增 `test/windows.test.mjs` | 在 Windows 上 `npm test` 也能跑 |
| 没复制 `demo/`（在线演示版的打包工具） | 部署用不到 |

以后 Mac 版有功能更新时，把对应文件同步过来即可；上表这些文件同步时注意保留 Windows 的改动。
