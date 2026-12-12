# 后手跟款工作台（tk-follow-workbench）· Windows 版

> 这个目录是 Windows 主机版，从 `../tk-follow-workbench/`（Mac 主机版，2026-12-12 main 上的版本）复制后做了尽量少的改动，改了什么见 [docs/Windows部署.md](docs/Windows部署.md) 最后一节。两个目录的数据（`data/`、`.env`）各自独立。

把《选品工作流程》思维导图**第二部分「后手跟随爆款」**的 8 个步骤串成一个服务：服务常驻在一台 Windows 主机上，团队在局域网里用浏览器打开网页使用，所有长任务在主机后台跑，页面实时看进度、日志和卡点。

> 确定性来自 TikTok 已验证的爆款，但滞后性强——所以要把“抓榜 → 比对 → 筛选 → 定价 → 素材 → 溶图 → 文案”尽量自动化，人只在需要判断的地方介入。

仓库里已有的阶段成果（`产品自动化文件整理/` 下的品牌清单、P5 采集结果、Echotik skill、格子标准、漏斗规则、BuddyLove 实跑结果、P001 算价模型、产品档案模板）都被接进来复用，见 [docs/流程与代码对照.md](docs/流程与代码对照.md)。

## ⚠️ 升级提醒：大模型换成局域网 Strata，已有的 .env 要手动改（2026-12-12）

图片打标、卖点文案用的大模型，从原来的 LM Studio（`LLM_API=lmstudio`）换成了局域网 4090 主机上的 **Strata（Qwen3.8-Flash-Next，文本 + 看图）**。

- **新装的**：安装脚本从 `.env.example` 生成的 `.env` 已经是新设置，只要填 `LLM_API_KEY`。
- **已经在用的主机**：`.env` **不会**自动更新，还指着旧的 LM Studio。拉完新代码后，用文本编辑器打开 `tk-follow-workbench-windows/.env`，把大模型那几行改成下面这样（没有的行加上，`LLM_API_KEY` 换成真实的 Key）：

```
LLM_API=openai
LLM_BASE_URL=http://192.168.1.218:8080/v1
LLM_API_KEY=<Strata API Key>
LLM_MODEL=qwen3.8-flash-next-unsloth-ud-q4_k_xl
VLM_MODEL=
LLM_REASONING=off
LLM_EXTRA_BODY=
LLM_TIMEOUT_MS=300000
LLM_CONCURRENCY=2
LLM_PRICE_IN=0
LLM_PRICE_OUT=0
VLM_IMAGE_TRANSPORT=auto
```

改完重新双击 `deploy\windows\安装并启动.bat`，再在 `tk-follow-workbench-windows` 目录里跑 `node --env-file=.env scripts/llm-probe.mjs` 核对（第 1 步连通、第 2 步 `reasoning_effort=none` 那行没有思考、第 3 步能看图）。

注意：

- **Key** 在 4090 主机上运行 `strata launch --show-key --preset "4090-LAN-2x-128K"` 获取；不要写进 git，只放在 `.env` 里。
- **网络**：Strata 只在局域网里开（明文 http，不做公网映射）。跑工作台的主机必须和 4090 在同一个局域网；以前通过 `111.x` 这类地址连 LM Studio 的主机，换过来后可能连不上。
- **一定要 `LLM_REASONING=off`**：Strata 默认深度思考，不关的话打标又慢、又可能只出思考不出结果。
- 4090 的 IP 变了改 `LLM_BASE_URL`；Strata 换了预设（槽数）改 `LLM_CONCURRENCY`；4090 上不要同时开 LM Studio。
- 火山方舟（`ARK_API_KEYS`）只用于第 7 步溶图的 Seedream，和这里的大模型无关，不用动；大模型没配好时也不会改用方舟，而是打标只做关键词、文案用模板草稿。

## 8 个步骤在哪里做

| # | 思维导图 | 页面 | 后台任务 | 做法 |
|---|---|---|---|---|
| 1 | 找到中位价 ≥ $180 的品牌，下载类目图片全量打标，抽象设计语言 | 1 品牌语言 | `brand.discover` `brand.probe` `brand.collect` `brand.import` `brand.tag` `brand.language` | **找新品牌**：一键从内置候选池（304 个美国市场品牌，7 个品类：女装·连衣裙 / 女装·综合 / 服饰配件 / 泳装 / 节日用品（非服装）/ 宠物用品（非食品）/ 清洁用品）+ 大模型推荐 + 粘贴的名单里找，每个实际打开官网核款数和正价中位数，网站热度用 Tranco 排名，女装勾选加入品牌库并马上采集；**官网采集与监控**：主机直接读品牌官网（Shopify 官方商品接口，锁美元），自动认出连衣裙类目（认错可改），拿款名、价格 / 划线价、每个尺码有没有货、全部图片、描述、畅销名次；品牌中位价改用官网实测的正价中位数；每采一次拍快照，和上次比出上新 / 下架 / 降价 / 涨价 / 尺码售罄 / 补货，可设每天定时采（「官网动态」和“卖得动的款”）；被 Cloudflare / DataDome 拦的站如实记下，走浏览器路线。24 个种子品牌（P5 brands.csv + 官网中位价），门槛可调（$180 → 13 个目标品牌）；导入 P5 采集结果或在主机上重跑 P5 脚本；打标 = 标题关键词（免费）+ 视觉大模型只看判不出的款（按图缓存、先估花费）；按“签名 DNA / 特色点缀 / 通用基础 / 刻意回避”算画像；打完标自动算设计语言（不到 10 款、或用的是导入画像的品牌不算），再自动重建当前项目的矩阵 |
| 2 | Echotik 商品榜 top1000，近 90 天动销筛选，图片打标 | 2 榜单 | `products.filter` `products.tag` `echotik.detail`（`echotik.collect` 实验） | **推荐**：导入 Echotik 商品库官方导出的 1000 条（表头前可有说明行，按文件顺序排，ID 被 Excel 存成数字的行拒收并提示；封面图马上存到主机，导出表里的封面链接约 24 小时就失效）；对漏斗走到「需求证据」的款（或前 N 款、打样名单）用 Ego Lite 打开详情页，只读页面看得见的区间概览、逐日销量（日销量趋势提示框）、低星优先的评论首页 50 条，每款当场落库，覆盖状态 complete/partial 可导出 xlsx，采完自动重建矩阵。**实验**：借页面请求头逐页翻私有接口（`echotik.collect`，未在真机验证，有 10008 限频风险）。三种方式的对比见 [docs/流程与代码对照.md](docs/流程与代码对照.md) §2 |
| 3 | 格子矩阵（矩阵版筛选规则 v1.2） | 3 格子 | `matrix.build`（`grid.assign` 只归格） | 在「格」上选战场、再回格内挑款，整条链只砍三次：硬门（落格之前砍：均价 $25–50、只连衣裙、标题无紧身/束腰/修身/戏服词、尺码读得到）→ 落进「人群 × 场景 × 风格」264 格（没看过图的风格=未看图，不进格）→ lang_k（命中几个中高价品牌的设计语言）→ 六个读数 G/H/I/J/K/N 判机会格（C1–C6，阈值 ±20% 体检）→ 格内择优（潜力款优先 → lang_k → 成交，取 min(8, 15%)，同店 ≤2）→ 配额（约 20 款，方向 ≤3、每方向 ≥4、同元素 ≤4、同店 ≤2；正式位只收上架 ≥90 天还在卖的持久款，90 天内起量的冲量新品只进 25% 探索位）。页面是三次砍款的流水条、六条通过数、格中格落地图（立体 / 平面两种看法）、格读数表、格×品牌热力 |
| 4 | 名单 + 验证前筛选 | 4 候选 | `matrix.build`（`funnel.run` 是旧算法对照） | 矩阵名单（正式位 / 探索位）再过当季、平替成立度、需求证据、能拍出来、综合分档、供应链审查；没进名单的款（格内备选、配额落选、格不是机会格、硬门出局）可以人工放行。旧的“每个品牌串行 8 轮漏斗”保留成品牌页签做对照 |
| 5 | 补一轮竞品数据，给定价和成本核算 | 5·6·8 打样名单 →「竞品与定价」 | `competitors.collect` `competitors.python` | Ego 里 Echotik 以图搜款 → 到手价 P25/P50/P75、锚点、低价拥挤度；三套算价口径（P001 / Echotik C_max / TK 旧公式）+ Go/No-Go；也能跑仓库里的 echotik-pricing-workflow |
| 6 | 整理 TK 详细图片、视频和链接 | 「TK 素材与链接」 | `assets.collect` | 下载主图/规格图/详情图到主机（`{款号}_{TK ID}_ref_{n}`），视频链接、商品页链接；上传补充；一键下载开品资料包 |
| 7 | 溶图：保存大牌参考链接，出对照图和单独图 | 7 溶图 | `seedream.generate` | 火山方舟 Seedream 5.5：参考图排序（图1、图2…，≤10 张）、提示词模板（TK 版型 + 品牌语言）、档位 × 比例、每张独立请求；定稿、对照图（TK | 大牌 | 我们）、成品尺寸裁切 |
| 8 | 整理卖点文案 | 「卖点文案」 | `copy.generate` | 按《产品档案》4 个工作表：自动字段 + 大模型初稿（没配模型用模板草稿）+ 合规检查（品牌名/款名/绝对化用语）→ 导出 xlsx |

首页「流程看板」把每个项目的 8 步状态（未开始 / 进行中 / 运行中 / 待人工处理 / 已完成）、计数和卡点从数据里算出来；「一键推进」会在上一步成功后自动排下一步，到需要人判断的地方停下。

## 结构

```
使用端（Windows / Mac 浏览器）            主机（常开的 Windows 电脑）
┌───────────────────────┐  局域网 HTTP  ┌──────────────────────────────────────────┐
│ 桌面快捷方式            │ ───────────▶ │ Node 22 服务 :4320（登录后自启常驻，零依赖） │
│  └ 默认浏览器打开网页   │ ◀─────────── │  ├ 网页 + JSON 接口 + 实时推送（SSE）       │
│   （不装任何程序）      │   SSE        │  ├ 后台任务：按车道限并发、可停下/继续/取消   │
└───────────────────────┘              │  ├ SQLite（data/workbench.sqlite）          │
                                       │  ├ ego-browser ─▶ Ego Lite ─▶ echotik.live  │
                                       │  ├ 局域网 Strata：看图打标、卖点文案的大模型  │
                                       │  ├ 火山方舟：Seedream 5.5（只用于溶图）       │
                                       │  └ python ─▶ 仓库里已有的 skill 脚本          │
                                       └──────────────────────────────────────────┘
```

- 服务端零依赖：`node:http`、`node:sqlite`、`node --test`；主机上不用 `npm install`。
- 浏览器操作照搬 [Frywag/1688-inquiry-agent](https://github.com/Frywag/1688-inquiry-agent) 已在真机跑通的做法：每个动作起一次 `ego-browser nodejs`、同一窗口排队、窗口只开在账号绑定的浏览器配置里、后台任务不抢人正在用的窗口、只识别滑块不破解、按账号控制节奏。
- 数据团队共享（开发、图片视频、运营在同一批款上协作），账号用于登录、记录操作人、绑定各自的 Ego 配置。第一个注册的是管理员。
- 品牌官网采集（`src/providers/brand-sites.mjs` + `src/domain/brand-catalog.mjs`）：服务端直连、零依赖，不用 Python。实测（2026-12，美国出口）：Shopify 的 10 家（Doen、Selkie、LoveShackFancy、Farm Rio、Faithfull、Hill House、Show Me Your Mumu、Buddy Love、Ivy City、Petal & Pup）都能直接采到；Free People、Anthropologie、Reformation、J.Crew、Meshki 服务器直连被拦（DataDome / Cloudflare / Akamai），Zimmermann 不是 Shopify。主机在国内时 Shopify 会按出口 IP 换币种，采集时带 country=US 锁美元，币种不是美元会在页面上标出来、不改中位价。
- 找新品牌（`src/domain/brand-discovery.mjs` + 候选池 `src/domain/brand-pool.mjs` + 任务 `brand.discover` + `src/providers/site-rank.mjs`）：候选三个来源——内置候选池（人工整理、2026-12-07 逐个打开官网核过，打不开的、多品牌买手店、主做男装的已剔掉；连衣裙 63、女装综合 42、服饰配件 49、泳装 29、节日用品 38、宠物用品 45、清洁用品 38）、文字大模型推荐（按人群年龄和门槛，记忆可能过时、官网可能编错，所以每个都实测）、粘贴的名单（只写品牌名的由大模型补官网）。连衣裙以外的品类：这类品牌整店基本就是这个品类，Shopify 整店抽样前 1000 款，去掉礼品卡、运费险、$1 以下占位、宠物食品零食（“非食品”）、男装童装（女装、泳装）后算正价中位数；门槛按品类（默认 女装综合 $120、配件 $80、泳装 $100、节日 $30、宠物 $30、清洁 $20，按实测分布定，页面上可改，连衣裙用品牌库门槛）；品牌库后面的打标、设计语言目前只做女装，其他品类留在候选库。本地大模型不联网，只知道训练时的品牌，所以候选池在这边实测过、模型推荐的也要实测。每个连衣裙候选：识别官网 → Shopify 读前两页算连衣裙正价中位数（非美元按约数汇率折算，标出来）；直连读不了、又有类目页地址的，勾“浏览器抽样核价”就用 Ego Lite 读一页。网站热度 = Tranco 全球网站排名（免费公开，只发域名；只代表全站流量，不分国家和人群）。年龄段只是候选池 / 大模型的判断，没有公开数据能核。结论随门槛实时重判（改门槛不用重核）；品牌库里已有的、忽略过的、两周内核过的不重复核。加入品牌库时：中位价用实测值（外币按汇率估 / 没核到用大模型估计，采集后自动换成官网实测），被拦的带上类目页走浏览器路线。实测（2026-12，这边机房出口，没开浏览器）：63 个候选 2 分钟核完，达标 41（如 Veronica Beard $548、Staud $495、Rouje $255），外币价 2，待核价 15（Sézane、Aritzia、ba&sh、Madewell、Ganni、Lilly Pulitzer 等热门站服务器直连被拦），价低于 $180 的 5 个。
- 新旧采集怎么替换：同一款按链接合并（款名、价格、图片、尺码更新，打过的标签保留）；官网这次没有的记“下架”，不删；第一次采到官网时，之前导入（P5 / CSV）而官网上已经没有的款也记下架。打标和设计语言只用“在售 + 近 365 天下架”的款，在售的先打；下架超过一年的自动不算。
- 浏览器路线（`src/providers/brand-browser.mjs` + Ego 动作 `brand-catalog`）：直连读不了的站由主机上的 Ego Lite 打开连衣裙类目页，在页面里读商品（URBN 状态 / JSON-LD / Next.js 数据 / 通用商品格子，按这个顺序试），按翻页参数翻页、滚动加载、Cloudflare 脚本挑战等它自己过；Shopify 站直连中途被拦会自动改走浏览器、在页面里调 products.json（仍有尺码）。已知类目页：Free People、Anthropologie、Reformation（`?sz=1000` 一页读完）、J.Crew、Zimmermann（`?p=` 翻页）、Meshki；别的站在品牌行「改」里填。用开发环境的 Chromium 模拟 Ego 实测：Zimmermann 326 款、Reformation 860 款（都有价格和主图）；Free People / Anthropologie 从机房 IP 打开也被 DataDome 拦，要在主机（真实浏览器 + 主机网络）上验证；J.Crew、Meshki 的浏览器路线还没实测。浏览器路线拿不到各尺码有货（Shopify 页内接口除外），监控只看上新 / 下架 / 价格。
- 立体视图（`public/viz3d.js`，Three.js r183 放在 `public/vendor/three-0.183.2/`，MIT 许可，不连外网、不用 npm）：
  - 首页「这批款怎么筛到名单」：粒子漏斗，一个点是一款商品，按最近一次建矩阵的数字从左往右流，硬门出局的红点、格内择优和配额落选的橙点从漏斗上掉出去，剩下的落成名单（绿 = 正式位、紫 = 探索位）。
  - 3 格子页「格中格落地图」默认是立体看板：11 场景 × 3 人群的大格，每格 3 × 3 根小柱（S1–S8 + 未看图）；柱高可换款数 / 成交 / 带语言款，柱子下段深色 = 带语言的部分，机会格有橙色光柱，鼠标停留看读数，点柱子列出款。「平面」是原来的格中格表格，选择记在浏览器里。
  - 拖动旋转；⌘/Ctrl + 滚轮缩放（普通滚轮照常滚页面）；Shift 或右键拖动平移；双击复位。手机上竖着排。颜色跟着浅色 / 深色主题走；系统开了「减弱动态效果」就不摆动、不流动；看不见时不渲染。浏览器不支持 WebGL2 时自动退回平面，首页不显示漏斗。

## 在 Windows 主机上安装

详细步骤和常见问题见 [docs/Windows部署.md](docs/Windows部署.md)。简要：

1. 装 Node.js 22.13+（https://nodejs.org，LTS 版 Windows 安装包）和 Git for Windows（https://git-scm.com，自带 git-lfs）；装好 Windows 版 Ego Lite 并启用命令行工具，在 Ego Lite 里登录 echotik.live。Python 3 可选（只有 Echotik 三步定价要用）。
2. `git clone` 本仓库，放在 OneDrive 同步**以外**的位置（例如 `C:\2027PD_TK`）；`git lfs pull --exclude="*.jpg,*.jpeg,*.png,*.webp,*.mp4"` 拉下数据文件（约 100 MB，安装脚本也会尝试）。
3. 双击 `tk-follow-workbench-windows\deploy\windows\安装并启动.bat`：检查环境、生成 `.env` 和邀请码、找到 ego-browser / Ego Lite / Python 的位置写进 `.env`、放行防火墙端口（弹一次管理员确认）、装成登录后自动启动的后台服务、等服务起来、打印给同事的地址。
4. 用记事本编辑 `tk-follow-workbench-windows\.env`：填 `ARK_API_KEYS`（Seedream），填 `LLM_API_KEY`（局域网 Strata 的 Key，在 4090 主机上 `strata launch --show-key --preset "4090-LAN-2x-128K"` 获取；地址和模型 `.env` 里已经默认填好，见下面“配置”），再双击一次安装脚本。填完模型先跑 `node --env-file=.env scripts/llm-probe.mjs` 核对。
5. 浏览器打开 `http://127.0.0.1:4320`，注册第一个账号（管理员）。想先看已有成果：`npm run import:existing`。
6. 其他脚本：`停止并卸载.bat`、`导出诊断包.bat`（打码后的日志、任务、异常，发给维护的人）、`测试看图打标.bat`。

其他同事：拷走 `deploy/windows/` 里的 `open-workbench.bat` 和 `open-workbench.ps1`，双击 `open-workbench.bat`（第一次问主机地址，`-CreateShortcut` 建桌面快捷方式）；也可以直接用浏览器打开安装脚本打印的地址。

临时开发运行：

```bash
cd tk-follow-workbench
cp .env.example .env
npm test
npm start
```

## 配置

全部在 `.env`，说明见 [.env.example](.env.example)。要点：

- **Seedream**：`ARK_API_KEYS`（逗号分隔，按请求轮询）、`SEEDREAM_MODEL=doubao-seedream-5-5-261028`、档位 `1K/1.5K/2K`、总像素 `921600–4624220`（官方 5.5 上限 8294400，扩大前先验证费用）、参考图 ≤10 张 ≤25MB、`watermark=false`、PNG、`b64_json`。Key 只在主机上，不下发到浏览器、不进日志和诊断包。
- **大模型**：默认用局域网 4090 主机上的 Strata（Qwen3.8-Flash-Next，文本 + 看图，OpenAI 兼容接口，`.env.example` 里已填好地址和模型，只要填 `LLM_API_KEY`）：`LLM_REASONING=off` 时带 `reasoning_effort:"none"` 关思考，局域网地址默认关思考、超时 300 秒、图片下载后 base64 放进请求，读返回里的 `timings` 算 token/秒；当前预设 2 槽，`LLM_CONCURRENCY=2`。火山方舟只用于第 7 步溶图（Seedream），大模型不走方舟。两种接口：`LLM_API=openai`：OpenAI 兼容 `/chat/completions`；`LLM_API=lmstudio`：LM Studio 原生 `/api/v1/chat`，用 `reasoning:"off"` 关掉思考、返回速度统计，图片只能 base64。视觉模型可以单独走另一个服务（`VLM_API` / `VLM_BASE_URL` / `VLM_API_KEY`）。同一服务所有任务合计最多 `LLM_CONCURRENCY` 路在途。模型名必须按控制台或 `/v1/models` 填写。没配时：打标只做关键词，文案用模板草稿。
- **品类标签库 + 标题优先打标（v3）**：每个品类一份标签库（`taxonomies/*.json`，页面「标签库」可以上传、在线编辑、用标题试打），写着这个品类的轴、取值、TikTok 标题里的英文说法（连衣裙库 20 个轴、900 多个关键词）和看图要点。打标先用关键词从标题取值：标题写明的轴直接定下来，不问模型；标题没写的才让本地视觉模型看图补，只输出还没定的短键（1197 款真实标题上平均每款从十六七个轴降到 11.7 个）；标题只说到大类的（floral 不分大花小花）只让模型在候选里选。模型拿不准的核心轴 ≥2 个才用大图复核；按图片内容缓存；品牌商品按品牌轮流看、分布稳定就停；跑之前估分钟数，可设“最多跑几分钟”。新品类可以照 `docs/标签库说明.md` 让 Claude 生成库文件再上传，新建项目时选库。图片默认下载后转 JPEG、长边 640，base64 放进请求；`VLM_IMAGE_TRANSPORT=host` 改走图床（`GEEKAI_API_KEY`）。探针 `scripts/llm-probe.mjs` 测连通、关思考、看图、图床、并发；双击 `deploy/windows/测试看图打标.bat` 用 10 张真实商品图测“只看图 / 标题优先”的准确率和速度（报告在 `logs/vision-check-*.html`）。
- **Ego / Echotik**：`EGO_DISABLED=1` 时只能用导入功能；接口翻榜（实验）的节奏 `ECHOTIK_PACE_MS`、`ECHOTIK_PAGES_PER_REST`、`ECHOTIK_REST_MS`；详情页采集 `ECHOTIK_DETAIL_BATCH`（每批款数，默认 10）、`ECHOTIK_DETAIL_REST_MS`（批间休息，默认 20000，±20%）、`ECHOTIK_DETAIL_ITEM_TIMEOUT_MS`（每款超时，默认 90000）、`ECHOTIK_DETAIL_MAX_DAYS`（区间最长天数，默认 183）。详情页采集要 Ego Lite 2.0 接口（`taskSpace` / `task.page`），主机页会显示有没有。

## Seedream 接入约定（按《Seedream 5.5 接入说明》）

- 同一个 `POST {ARK_BASE_URL}/images/generations`：没有参考图省略 `image`，一张传字符串，多张传数组保持顺序；不发旧版 `stream` / `sequential_image_generation`（ep- 接入点确需时设 `SEEDREAM_LEGACY_FIELDS=1`）。
- `size` 发像素：档位 × 比例按 16 的倍数换算（1.5K·3:4 → 1328×1760，1K·970×300 → 1840×560），页面上的 `quality` 不会原样发给上游。
- 参考图按文件头识别格式；浏览器里先缩到长边 1600、白底 JPEG 85（≥1MB 且长边 >1600 或 ≥2MB 时），主机上有 `sips` 时对链接取来的图做同样处理。
- 每张图一个独立请求、单独计费；只发一次，不自动重试。先写 `*.metadata.json`（请求 ID、usage、请求摘要），再解码保存 PNG；文件已存在拒绝覆盖。
- 错误：401/403 鉴权、400 参数、404 模型、429 区分限流和余额不足、5xx/超时/断线标“结果不确定”（要先到控制台核对，确认后才能重新提交）、HTTP 200 无图保留证据、写盘失败把原图放到临时目录。
- 命令行示例：`node scripts/seedream-example.mjs --prompt "…" --size 1.5K --dry-run`（不发请求）。

## 测试

```bash
npm test     # 90 个测试，约 20 秒，不访问外网、不花钱
```

- Seedream：尺寸表、参考图、请求体、先写 metadata、拒绝覆盖、Key 轮询、429 两种、5xx/超时/无图、并发排队（模拟上游 `test/helpers/mock-upstream.mjs`）。
- BuddyLove 回归：用 `BuddyLove匹配结果.csv` 复原画像后重新打分，1197 款里 1195 款分档一致（2 款正好落在 0.50 四舍五入边界），最大残差 0.002。
- 格子矩阵（清洁去重、四道硬门、落格置信度、lang_k、六个读数与六条、C5 两种算法、上架时间两条路、格内择优、配额与探索位）、旧漏斗、定价（P001 例子 $33 → ¥87.3188）、商品导入、xlsx/csv。
- Ego 动作脚本：配置核对、人工占用、`echotik-ranking` 在 Chromium 假页面里“拦请求头 → 带头翻页 → 滑块停下”（没装 Playwright 时自动跳过）。
- Echotik 详情页采集：工具包的评论排序用例、概览销量对账（万/亿精度）、183 天区间、错误码；拼出的 Ego 脚本能编译，空间归属（人在用时只有人点开始/继续才收回）、停止标记、p1 兜底；适配层逐行回传、出错带错误码；官方导出 xlsx/CSV 导入（说明行、`商品Id`、被存成数字的 ID 拒收、保持顺序）；覆盖规则（complete 不降级、partial 写明差多少、blocked_auth）；月销 → 2–5 月判断、评论统计和痛点；接口链路（分批、落库、覆盖、xlsx、自动重建矩阵、验证码停下后继续、取消）。
- 整条接口链路：假 Ego + 模拟方舟，从品牌打标一直跑到资料包下载，含账号权限。

## 演示版（发给别人熟悉流程）

`demo/` 生成一份不连主机的演示版：页面就是 `public/` 里的真实页面，`/api/` 请求由浏览器里的模拟层回答。数据是用真实服务端程序和虚构的商品、品牌录下来的；点到导入、采集、继续、生图这些操作时，按录制的时间线加速回放任务进度。每个页面右下角有演示向导，按真机测试的顺序带着走。

```bash
node demo/record/record.mjs   # 重新录数据（要 Playwright + Chromium），写 demo/data/fixtures.json
node demo/build.mjs           # 打包到 demo/dist/，入口 tk-demo.html
```

页面或接口改了以后重跑这两条。`demo/build.mjs` 找不到要替换的代码时会直接报错，按提示改它。

发给别人：把 `demo/dist/` 整个文件夹打包成 zip，对方解压后双击 `打开演示.html`；或者把文件夹放到任意静态网站上，入口是 `tk-demo.html`。向导一共 17 步，和真机核对清单的顺序一致；进度只存在看的人自己的浏览器里。

## 验证情况

- **测试**：上面列的都在单元测试、模拟上游或 Chromium 假页面里跑过；页面在无头 Chromium 里点过一遍（登录、看板、各步骤页、加入打样、算价、上传素材、生图、定稿、对照图、文案、资料包）。
- **未验证（要在主机上核对）**：Echotik 详情页三项（区间概览、每日销量、评论首页）的在线端到端采集（工具包现场试跑停在登录/安全验证检查处；先做单商品试采）、Ego Lite 2.0 接口在主机上的版本；Echotik 真实接口（`dateRange=90` 是否可用、商品库的类目参数名、能否翻过 1000 条、以图搜款上传、视频/趋势接口的返回结构）、Seedream 和大模型的真实调用、Python skill 在 Mac 上跑、launchd 安装脚本、Windows 启动脚本。步骤见 [docs/真机核对清单.md](docs/真机核对清单.md)。

## 目录

```
src/
  server.mjs  app.mjs  config.mjs  store.mjs  repo.mjs
  host/       accounts.mjs（账号、会话）  monitor.mjs（Ego 健康、异常、诊断包、钉钉）
  pipeline/   jobs.mjs（后台任务）  handlers.mjs（每种任务做什么）  steps.mjs（8 步定义和状态）
  domain/     brands  tagging  matching  grid  funnel  products  reviews  pricing  fusion  copywriting
  providers/  seedream.mjs  llm.mjs  ego-adapter.mjs  echotik-page.mjs  echotik-detail.mjs  python-runner.mjs  fetch-image.mjs
  lib/        http  xlsx  csv  image-info  spawn-cli（Windows 上起 .cmd / .ps1 命令行工具）
public/       index（流程看板） brands products grid funnel selections studio jobs host login account + shell.js common.js app.css viz3d.js（立体视图）
              vendor/three-0.183.2/（Three.js，目录名带版本号，服务端按一年缓存）
scripts/      import-existing.mjs  seedream-example.mjs  echotik-probe.mjs
deploy/       windows/*.bat（双击用）+ *.ps1（安装、看护进程、停止、诊断、打开工作台）
test/         *.test.mjs  helpers/mock-upstream.mjs
docs/         流程与代码对照.md  真机核对清单.md  Windows部署.md
```
