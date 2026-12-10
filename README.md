# bareloop

一个模型、一个循环、几个工具。没有框架，没有编排图，没有中间件。

它的全部主张只有一句：**上下文是租金，跑不完等于没跑。**

---

## 这是什么

一个跑在本机终端里的 mini agent 内核。约 4.3 千行 Node（ESM）加 1.5 千行单文件界面，零框架依赖，模型侧只要求 OpenAI 兼容的 `/chat/completions`。

它不是一个"通用 Agent 平台"，是个人用的、能被读懂的一个循环。设计上刻意做了三个取舍：

**1. 前缀缓存优先，宁可少省一点 token。**
system prompt 是 KV 缓存前缀的第一条消息，改一个字整段作废。所以运行期的所有提醒都不写进 history，而是临时追加到 messages 末尾、下一步自然消失。同理拒绝了"轮内回收历史工具输出"这种做法——改写历史会让那一段之后的前缀全部失效，实测一次白付 25,289 token。

**2. 工具要一次给出模型真正需要的东西。**
`read_file` 每行带行号（`12│代码`），模型引用位置时直接照抄，不用为了核对行号再跑一次 grep。这一条把一次 15 文件评审里的核对型 grep 从 16 次降到几乎为零。

**3. 必须收口。**
连续 8 步只有只读、且一个产物都没落盘，内核会明确要求它先写骨架；一轮干完却没有任何工具调用时，分三路处理——纯聊天不收口、已落产物自动 `goal_done`、干完活没产物最多催两次，仍不行就按 `partial` 留下阶段结果。不许悄无声息地结束。

## 实测

同一条任务：通读 `mini/` 下 15 个模块，写 3000~4000 字评审报告，每个问题都要标 `文件:行号`。

| | 改前 | 改后 |
| --- | --- | --- |
| 步数 | 30（撞上限，无产物） | **21（真 finish）** |
| 耗时 | 7 分 59 秒 | **5 分 32 秒** |
| 产物 | 0 个 | `review-report.md` 20,470 B |
| 行号引用 | — | 132 处，132 个全部存在 |
| prompt 总量 | 1,851,624 | **1,512,218（−18%）** |
| 未命中 token | 107,752 | 133,146 |
| 缓存命中率 | 94.2% | 91.2% |

关于最后两行：命中率下降是分母变小导致的假象。前缀缓存下，一次会话所有 miss 的绝对下界等于最终上下文长度，这次是 116,861 / 1,512,218 → **上限 92.3%**，实测 91.2%。按"未命中 1、命中 0.1"折算输入成本，282k → 271k，反而更便宜。

简单任务（写两行到文件）：3 次往返 / 中位 22.2 秒 → **2 次往返 / 2.9 秒**，多出来的那一趟是内核逼它"写完再验证一遍"。

---

## 环境要求

- **Node.js 18+**（用到全局 `fetch`；没有用到 Node 20 专有 API）
- Windows 上按 PowerShell 5.1 设计（工具描述里写明了不要用 `&&`）。Linux / macOS 未测试
- 模型服务：任何 OpenAI 兼容端点，需要支持 `tools` 调用和流式

运行期依赖只有两个：`chalk`（终端着色）、`yaml`（读模型配置）。

```bash
npm install
```

## 快速开始

### 1. 配模型

三种方式，优先级从高到低：

**a. 环境变量**（最直接）
```bash
MINI_BASE_URL=https://api.example.com/v1
MINI_API_KEY=你的密钥
MINI_MODEL=某个支持工具调用的模型
```

**b. 在网页界面里填**，存到 `.mini/provider.json`（`chmod 600`）。改模型不用重填密钥。

**c. 复用本机已有的 MiniMax 配置**：读 `~/.minimax/config.yaml` 里 `custom_provider` 下由 `MINI_PROVIDER` 指定的那一段（默认 `commandcode`）。配置文件路径可用 `MINI_CONFIG` 改。

### 2. 跑起来

```bash
npm run web     # 网页界面，默认 http://127.0.0.1:8787
npm start       # 终端 REPL
```

网页界面是单文件 `mini/ui.html`，通过 SSE 接事件流，没有前端构建。

## 目录结构

```
mini/
  index.js      CLI 入口
  server.js     本地 HTTP + SSE 界面（8787）
  agent.js      主循环、上下文装配、压缩、收口        ← 核心
  tools.js      工具定义与实现（18 个）
  filter.js     工具结果的入口过滤（工程层 trim + 模型层抽事实）
  llm.js        OpenAI 兼容流式客户端 + usage 归一
  session.js    会话存储、消息拼装、token 估算
  config.js     模型/单价/审批档位配置
  web.js        搜索与抓页
  docs.js       Word/Excel/PPT/PDF/zip 转文本
  vision.js     看图
  memory.js     长期记忆
  repl.js       终端交互
  render.js     终端 Markdown 渲染
  util.js       零碎工具
  ui.html       单文件网页界面
docs/           架构说明与性能方案（含全部实测数据）
```

运行期目录（全部在 `.gitignore` 里，不会进仓库）：

| 目录 | 内容 |
| --- | --- |
| `.mini/` | 会话 JSONL、当前会话指针、模型选择、审批档位、界面里填的密钥 |
| `workspace/YYYY-MM-DD/<会话>/` | 按天、按会话分目录的产物，也是 shell 的工作目录 |
| `notebook/` | 跨多轮目标的 plan.md / log.md |
| `memory/` | 长期记忆（`MEMORY.md` 索引 + `topics/`） |

## 工具

| 工具 | 说明 |
| --- | --- |
| `shell` | 跑 PowerShell，几条命令用 `;` 串起来 |
| `read_file` / `write_file` / `edit_file` | 读写任意文本文件，`read_file` 输出带行号；改已有文件走 `edit_file`，只给要替换的那一段 |
| `grep` / `glob` | 找内容、找文件；`grep` 的 `path` 指到单个文件时只扫那个文件 |
| `read_doc` | Word / Excel / PowerPoint / PDF / html / zip 转文本 |
| `read_image` | 看图，可以带一个问题让它直接回答 |
| `web_search` / `source_read` / `fetch_url` | 搜索（返回带 `s1`/`s2` 稳定编号的索引卡）、按编号取全文、直接抓已知网址 |
| `notebook_list` / `notebook_read` / `notebook_write` / `notebook_append` | 目标笔记 |
| `memory_read` / `memory_write` | 长期记忆 |
| `finish` | 宣布完成，带上结论和值得长期记住的事实 |

所有工具结果进上下文前都过一遍 `filter.js`：工程层确定性压缩（去 ANSI、抹重复行、保头保尾），压不动的大结果再花一次模型调用抽出"会影响下一步动作"的事实。`read_file` / `read_doc` 原样放行——它们自己分了段，再削只会让模型重读一遍。

## 环境变量

| 变量 | 默认 | 作用 |
| --- | --- | --- |
| `MINI_BASE_URL` / `MINI_API_KEY` / `MINI_MODEL` | — | 模型服务，优先级最高 |
| `MINI_PROVIDER` | `commandcode` | 用 `config.yaml` 里哪个服务商 |
| `MINI_CONFIG` | `~/.minimax/config.yaml` | 模型配置文件路径 |
| `MINI_PORT` | `8787` | 网页界面端口 |
| `MINI_HOST` | `127.0.0.1` | 绑定地址 |
| `MINI_TOKEN` | 空 | 设了就必须带 `?token=xxx` 访问 |
| `MINI_MAX_STEPS` | `50` | 单轮步数上限，撞上先强制收尾 |
| `MINI_COMPACT_TOKENS` | `40000` | 上下文超过就压缩一次 |
| `MINI_KEEP_ROUNDS` | `8` | 压缩后保留最近几轮原文 |
| `MINI_NUDGE_AFTER_READONLY` | `8` | 连续只读几步就要求先落盘 |
| `MINI_FILTER` | — | 设 `off` 关掉模型层过滤 |
| `MINI_FILTER_MIN_TOKENS` | `2500` | 多大的结果才值得过模型层 |
| `MINI_FILTER_MAX_CALLS` | `2` | 一轮最多过滤几次 |
| `MINI_APPROVAL_TIMEOUT` | `600000` | 等用户点"允许"多久算拒绝 |
| `MINI_VISION_MODEL` | `deepseek/deepseek-v4-flash-vision-exp` | 看图用的模型，也会读 `.mini/vision` |

---

## 部署方案

**先明确一件事：这是本地单用户工具，设计上就不该上公网。** 它能跑 shell、能读写任意文件，鉴权只有一个可选的 `?token=`。所以下面只讲本机常驻，不提供 Dockerfile，也没有任何云部署验证。

### 默认形态：本机 + 浏览器

```bash
npm install
npm run web
# 打开 http://127.0.0.1:8787
```

绑 `127.0.0.1`，只有本机能连。这是推荐用法。

### Windows：后台常驻

关掉终端窗口服务就没了，用 `Start-Process` 起一个隐藏窗口的进程，日志重定向到文件：

```powershell
Start-Process 'D:\Program Files\nodejs\node.exe' `
  -ArgumentList 'mini/server.js' `
  -WorkingDirectory '你的仓库路径' `
  -RedirectStandardOutput '.mini\server.out.log' `
  -RedirectStandardError  '.mini\server.err.log' `
  -WindowStyle Hidden -PassThru
```

改完代码要重启才能生效：

```powershell
# 找到占用端口的进程并结束
Get-NetTCPConnection -LocalPort 8787 -State Listen | Select-Object -ExpandProperty OwningProcess | ForEach-Object { Stop-Process -Id $_ -Force }
# 然后重新执行上面的 Start-Process
```

注意 `server.err.log` 被进程占着，读它会报 IOException——用 `Get-Content` 读，别用 `Get-Content -Wait` 之外的花式操作。

开机自启可以把上面那段包成 `.ps1`，丢进 `shell:startup`（Win+R 输入即可打开启动文件夹）。

### 局域网访问（自己知道在做什么才做）

```powershell
$env:MINI_HOST='0.0.0.0'; $env:MINI_TOKEN='一段足够长的随机串'; npm run web
```

- **必须设 `MINI_TOKEN`**。不设的话启动时会打一行警告：同网段的人可以直接控制这台机器执行命令。
- 访问地址变成 `http://<本机IP>:8787/?token=<那串>`，token 走 query string，会留在浏览器历史里，别在公用机器上这么用。
- 真要跨网访问，套一层 Tailscale / frp 这类隧道，不要把 8787 直接映射到公网。

### 已知的启动代价

服务重启后第一句话有冷启动，实测 3 次新进程首个请求分别是 4.3 s / 17.8 s / 14.3 s。这是上游排队，不是代码问题，`docs/kernel-perf-plan.md` 里记了数据，预热方案还没做。

## 不做的事

这些是刻意不做的，不是没来得及：

- **精简 system prompt / 工具 schema**：实测同一热进程交错各 4 次，42 token 和 2015 token 的 TTFT 中位数是 13.3 s 和 8.8 s，样本内方差远大于组间差异——没有证据表明体积影响延迟。
- **轮内回收历史工具输出**：会改写历史，打断前缀缓存，实测一次白付 25,289 token。
- **把写入的正文折成占位符**：能省 33% 上下文，但历史里留下"正文可省略"的样本，模型会照着学——实跑一次就把 26,857 字符写成了 68 字节的占位文件。
- **批量 `read_files`**：模型本来就能在一个回合里并列多个 `read_file`，再加一个批量工具只是多一套 schema。

## 文档

- [`docs/architecture.html`](docs/architecture.html) — 架构图与请求构成
- [`docs/kernel-perf-plan.md`](docs/kernel-perf-plan.md) — 性能实测全量数据（往返、TTFT、缓存、模型变体对比）

## 状态

个人在用的东西，不是产品。接口和文件格式会变。没有测试套件——验证方式是拿真实任务跑，数据都记在 `docs/` 里。
