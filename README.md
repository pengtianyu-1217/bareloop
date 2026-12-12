# bareloop

一个模型、一个循环、几个工具。运行时依赖为 `chalk` 和 `yaml` 两个包。

## 这是什么

跑在本机终端里的 mini agent 内核，约 4.3 千行 Node（ESM），加 1.5 千行单文件网页界面。模型侧要求 OpenAI 兼容的 `/chat/completions` 接口，需要支持 `tools` 调用和流式返回。

## 三步装上

1. **Node 18.17 以上**（内核用了 `AbortSignal.any`）。没有的话：`winget install OpenJS.NodeJS.LTS`
2. **一条命令装**：在你想要的目录里开终端跑这一行，源码、依赖和启动器都落在**当前目录**下。

```powershell
$z="$env:TEMP\bareloop.zip";$d="$env:TEMP\bareloop-src";ri $d -Recurse -Force -EA 0;irm https://codeload.github.com/pengtianyu-1217/bareloop/zip/refs/heads/main -OutFile $z;Expand-Archive $z $d -Force;& "$d\bareloop-main\install.ps1" -Local;ri $z,$d -Recurse -Force -EA 0
```

这一行取的是仓库压缩包，再把包里的 `install.ps1` 跑起来（`-Local` 用包里的源码，不再重新下载一次），拿到的永远是 `main` 最新提交。几点都是踩过的：**先落到文件再执行**，脚本带 UTF-8 BOM（不带的话 Windows PowerShell 按 ANSI 读，中文全乱），而 `irm … | iex` 会把 BOM 当成命令名、`param()` 跟着失效；**不走 jsDelivr**，它的 `@main` 分支解析缓存 12 小时，推完新提交还在发旧脚本（分支和文件级 purge 两轮都没用，实测仍是旧版），发出去的命令就会按上一版的行为装；`raw.githubusercontent.com` 在国内常年超时（实测 20 秒无响应），codeload 实测 1.9 秒 / 196 KB。整条空目录实测 4.2 秒，临时文件自己删掉。

跑完当前目录下多一个 `bareloop/`：`mini/`、`docs/`、`node_modules/`，加上两个入口 `bareloop.exe`（9 KB）和 `bareloop-web.cmd`。再跑一次是更新——代码覆盖，`.mini/`、`workspace/`、`notebook/`、`memory/` 不动。可选参数：`-Dir <目录>`、`-Local`（用当前目录的源码装）、`-Path`（顺手把安装目录加进用户 PATH）。

3. **配模型**（下一节），然后双击 `bareloop.exe`。

不想跑脚本，手动也是三行：

```bash
git clone https://github.com/pengtianyu-1217/bareloop
cd bareloop
npm install
```

## 配模型

仓库里没有任何密钥，这一步躲不开。三种方式，优先级从高到低：

**a. 环境变量**
```powershell
$env:MINI_BASE_URL='https://api.example.com/v1'
$env:MINI_API_KEY='你的密钥'
$env:MINI_MODEL='支持工具调用的模型名'
```

**b. 网页界面里填**：双击 `bareloop-web.cmd` → 设置面板「模型服务」，存到 `.mini/provider.json`（权限 600）。改模型时可以留空密钥，沿用上次的。这条路要有配置才进得去——完全没有模型配置时服务直接退出，所以第一次走 a 或 c。

**c. 读本机 MiniMax 配置**：`~/.minimax/config.yaml` 里 `custom_provider` 下由 `MINI_PROVIDER` 指定的一段（默认 `commandcode`），路径可用 `MINI_CONFIG` 改。

模型服务要兼容 OpenAI 的 `/chat/completions`，并且支持 `tools` 调用和流式返回；不支持的话第一轮就停住。

## 启动

安装目录里有两个入口，名字就是答案：

| 双击 | 得到什么 |
| --- | --- |
| `bareloop.exe` | 终端界面（等宽字体的 REPL），`/set` `/sessions` `/history` `/exit` 都在这里 |
| `bareloop-web.cmd` | 网页界面，浏览器自己打开（默认 http://127.0.0.1:8787） |

命令行等价写法：

```bash
bareloop.exe              # 终端
bareloop.exe web          # 网页，起来后自动开浏览器
bareloop.exe --dir D:\项目 # 数据写到别处
```

`bareloop.exe` 是 9 KB 的转发桩：找 `node.exe` → 起 `mini/index.js` 或 `mini/server.js` → 等它退出。它**不是** Node 运行时（那种单文件要 100 MB），所以改内核代码不用重编它；`launcher/bareloop.cs` 是它的源码，安装脚本用系统自带的 `csc.exe` 现场编译，平时不用碰。缺 `csc.exe` 时等价命令是 `node mini/index.js` 和 `node mini/server.js`。

`workspace/`、`notebook/`、`memory/`、`.mini/` 都在**程序所在目录**：双击、快捷方式、从别的目录调用都一样，整个文件夹拷走就能接着用；`--dir` 可以把数据写到别处。终端里 `Ctrl+C` 只中断当前这一轮。

网页模式先探端口：那个端口上已经有一个 bareloop 在跑就直接开它，不会再起第二个（否则第二次双击只会看到 `EADDRINUSE` 一闪而过）。exe 没有代码签名，首次运行 Windows 会提示「未知发布者」，选「仍要运行」。

## 实现上的取舍

**前缀缓存**。system prompt 是 KV 缓存前缀的第一条消息，改动会让整段缓存失效。运行期的提醒追加在 messages 末尾，下一步自然消失，不写进会话文件。轮内的历史工具输出也不回收：改写历史会让那之后的前缀全部失效，实测一次白付 25,289 token。系统提示里只剩两个还会变的项：记忆索引（写记忆那一轮的下一步整段重建一次，代价就是当时的整个上下文，两次实测 12,689 和 6,706 token 全价）和会话跨天；笔记本「有没有内容」在会话开头算一次就冻结，写多少条笔记都不动前缀。

**工具输出直接可用**。`read_file` 每行带行号（`12│代码`），引用位置时照抄行号。一次 15 文件评审里，为核对行号而跑的 grep 从 16 次降到 0 次。

**收口**。连续 8 步只调用只读工具且没有产出时，内核要求先落盘。一轮结束时若没有工具调用，按三种情况处理：本轮从未调用工具（纯聊天）直接结束；已有产物，写入 `goal_done`；没有产物，最多催两次，仍没有就按 partial 记录当前结论。

**探索预算**。两条线触发决策点：连续 12 步没有产物（`shell` 也算探索），或者一轮累计走到 12 步——边读边写的评审任务走后者，以前它永远触发不到。到了只准回判断，不准继续收集：已排除什么、还剩几条路、能不能做成；只回正文也算交差，不会被逼着落盘。同一个目标重复 3 次同样会被拦，按工具语义算——`read_file` 换个 `offset` 读同一个文件算同一次。预算翻倍（24 步）就强制收尾，只留 `finish`。

**墙钟预算**。步数之外还有一条独立的时间线（默认 15 分钟）：到点不再探索，这一轮只留 `finish`，把做到哪、卡在哪写进 summary，而不是被外层硬断。

## 实测

任务：通读 `mini/` 下 15 个模块，写 3000~4000 字评审报告，每个问题标出 `文件:行号`。

| | 改前 | 改后 |
| --- | --- | --- |
| 步数 | 30（撞上限） | 21（调用 finish） |
| 耗时 | 7 分 59 秒 | 5 分 32 秒 |
| 产物 | 0 个 | `review-report.md` 20,470 B |
| 行号引用 | — | 132 处，132 个全部存在 |
| prompt 总量 | 1,851,624 | 1,512,218（−18%） |
| 未命中 token | 107,752 | 133,146 |
| 缓存命中率 | 94.2% | 91.2% |

命中率下降是分母变小导致的。前缀缓存下，一次会话所有 miss 的绝对下界等于最终上下文长度：116,861 / 1,512,218，上限 92.3%，实测 91.2%。按"未命中 1、命中 0.1"折算，输入成本 282k → 271k。

简单任务（写两行到文件）从 3 次往返、中位 22.2 秒降到 2 次往返、2.9 秒。差的那一趟是写完文件后又跑命令验证。

---

## 平台与编码细节

- 平台：Windows、Linux、macOS 跑同一份代码，差异全收在 `mini/platform.js`
  - Windows：`shell` 走 PowerShell 5.1，多条命令用 `;` 串联，不要用 `&&`；输出编码由命令前缀钉成 UTF-8
  - Linux / macOS：`shell` 走 `$SHELL`（找不到就 `/bin/bash`，再不行 `/bin/sh`），`;` 和 `&&` 都能用；没设 `LANG` 时子进程按 `C.UTF-8` 起
  - 可选外部程序：`.doc` 转换 Windows 用本机 Word、Linux/macOS 用 libreoffice（`soffice`）；大图缩图 Windows 用 System.Drawing、其他平台用 ImageMagick（`magick` / `convert`）。缺了不影响主流程：`.doc` 会直接说清缺什么，大图原样发出去
- 文本编码：读文件、读子进程输出、读网页都先试 UTF-8，出现替换符再按 GB18030 解；UTF-8 BOM 读时摘掉、写回时补上；`edit_file` 的换行跟着文件原有的 CRLF / LF 走
## 目录结构

```
mini/
  index.js      CLI 入口
  server.js     本地 HTTP + SSE 界面（8787）
  agent.js      主循环、上下文装配、压缩、收口
  tools.js      工具定义与实现（19 个）
  filter.js     工具结果入口过滤（工程层 trim + 模型层抽事实）
  llm.js        OpenAI 兼容流式客户端，usage 归一
  session.js    会话存储、消息拼装、token 估算
  config.js     模型、单价、审批档位
  settings.js   界面能改的设置项：文件存储、环境变量覆盖、范围校验
  web.js        搜索与抓页
  docs.js       Word/Excel/PPT/PDF/zip 转文本
  vision.js     看图
  memory.js     长期记忆（索引 + 去重 + 上限）
  selfcheck.mjs 记忆与笔记本的自检，npm run selfcheck
  repl.js       终端交互
  render.js     终端 Markdown 渲染
  util.js       杂项
  ui.html       单文件网页界面
docs/           架构说明与性能实测
```

运行期目录均在 `.gitignore` 中：

| 目录 | 内容 |
| --- | --- |
| `.mini/` | 会话 JSONL、当前会话指针、模型选择、审批档位、网页里填的密钥、界面设置（`settings.json`）、后台任务登记（`jobs/`） |
| `workspace/YYYY-MM-DD/<会话>/` | 按天按会话分目录的产物，也是 shell 的工作目录 |
| `notebook/` | 会话笔记本：一会话一本，文件名是会话开始时间，模型自己决定记不记 |
| `memory/` | 长期记忆：`MEMORY.md` 索引每次注入（硬上限 40 条 / 2 KB），细节在 `topics/` |

三层存储区别只在三件事上——谁写、什么时候进上下文、什么时候丢：

| | 会话历史 | 笔记本 | 长期记忆 |
| --- | --- | --- | --- |
| 谁写 | 程序每步自动追加 | 模型自己决定，可写可不写 | `finish` 的 `memory` 参数，或用户明确说「记住」 |
| 进上下文 | 最近 8 轮原文 + 压缩摘要 | 不自动进内容；提示词里只给路径和有没有内容 | `MEMORY.md` 索引每轮注入 |
| 什么时候丢 | 超过 40k token 折叠成 400 字摘要 | 不丢，跟着这个会话走 | 不丢，靠上限逼着合并、把细节搬进 `topics/` |
| 装什么 | 这一轮的言行，包含工具结果 | 压缩后会丢、接着做还要用的：决定和原因、约束、产物路径、下一步 | 跨会话、跨项目都成立的事实：偏好、约定、踩过的坑 |

笔记本是「抗压缩的锚点」：会话历史会被折掉，笔记不会。写不写由模型判断（跨多轮、可能中断、后面要靠这些参数才接得上才写），一次能做完的任务不写。`notebook_read` / `write` / `append` 不传 `name` 就是本会话这本，`name` 只给项目级笔记用。

## 设置面板与会话管理

网页界面右上角两个入口：「设置」和「会话」。原先只能改代码或环境变量的项都收进设置面板了。设置面板分外观 / 模型 / 审批 / 运行 / 存储五页，一页放一屏，不用滚。

### 能改什么

| 分组 | 项 |
| --- | --- |
| 外观 | 浅色 / 深色；主色 6 个预设（orange / blue / green / violet / rose / slate）或直接填 `#rrggbb` |
| 模型服务 | 接口地址、密钥、模型；单价（输入 / 缓存命中 / 输出） |
| 审批 | 档位（需要确认 / 自动执行）、等「允许」的超时秒数 |
| 运行 | 单轮步数上限、墙钟预算、压缩线、压缩后保留轮数、只读几步后催落盘、工具结果过滤与阈值 / 次数上限 |
| 看图 | 看图模型名 |
| 存储 | 启动目录、工作区、笔记本、记忆、设置与会话的实际路径，只读展示 |

外观同时存 `localStorage`（首屏不闪）与 `.mini/settings.json`（换浏览器还是同一套），进页面时以服务端为准。

### 存哪儿、什么时候生效

存在 `.mini/settings.json`。取值三层，高的盖低的：**环境变量 > settings.json > 内置默认**。

运行参数每轮开头现读一次（`agent.applySettings()`），面板里改完存一下，下一轮就是新值，不用重启进程；面板会把被环境变量钉住的项标出来，那种情况只有改环境变量或去掉它才动得了。端口、绑定地址、token 是进程启动前就要定的，不在面板里。

数值项有范围（比如步数 1~500、压缩线 4000~1,000,000），越界的提交会直接被拒并回一句原因，不会静默存成别的值。

### 会话按工作目录分组

会话列表按 `workDir` 分组：指定过目录的组排在前面，没指定的归到「默认存储」垫底。折叠状态记在 `localStorage`，刷新还在。

点「新建」直接用默认存储（`workspace/YYYY-MM-DD/<会话>/`），不多问；要指定目录就点面板头部的「选目录」（只列子目录，带上一级 / 用户目录 / 仓库目录），或者在某个目录分组的组头上点「+」，新会话就落在那组目录里。工作目录只在会话创建时确定，之后不跟着变。

### 产物文件浏览

会话面板下半区就是产物文件区，跟着当前会话走，不用来回切面板；会话行上的文件夹图标可以把文件区单独盯到某个会话（不动当前会话）。列的是这个会话工作目录下的东西（目录在前）。文本文件点开直接预览（超过 200 KB 只显示前段），图片等二进制走原始字节，右上角可下载。路径用 `resolveInside()` 做前缀校验，`..` 和绝对路径都出不去这个会话的工作目录。

### 新增接口

| 接口 | 说明 |
| --- | --- |
| `GET /api/settings` | 当前设置、每一项的来源（`default` / `file` / `env`）、看图模型的实际取值 |
| `POST /api/settings` | 只合并传进来的键；成功后落到所有会话实例上并广播 |
| `GET /api/browse?path=` | 目录选择器：`path`、`parent`、子目录、仓库目录、用户目录 |
| `GET /api/files?session=&path=` | 列会话工作目录下的条目 |
| `GET /api/file?session=&path=[&raw=1][&dl=1]` | 预览或下载单个文件 |

`POST /api/new` 多了一个可选参数 `workDir`，不传就是默认存储。

## 工具

| 工具 | 说明 |
| --- | --- |
| `shell` | 执行命令：Windows 是 PowerShell 5.1（多条用 `;` 串联），Linux/macOS 是 bash（`;` 和 `&&` 都行） |
| `job` | 后台任务：`action=start` 起、`wait` 等（可带 `timeout` / `until`）、`peek` 看尾部输出、`stop` 停、`list` 列 |
| `read_file` / `write_file` / `edit_file` | 读写文本文件，`read_file` 输出带行号；修改已有文件走 `edit_file`，只给要替换的片段 |
| `grep` / `glob` | 按内容找、按文件名找；`grep` 的 `path` 指向单个文件时只扫该文件 |
| `read_doc` | Word、Excel、PowerPoint、PDF、html、zip 转文本 |
| `read_image` | 看图，可以附带一个问题 |
| `web_search` / `source_read` / `fetch_url` | 搜索返回带 `s1`、`s2` 编号的索引卡；`source_read` 按编号取全文；`fetch_url` 直接抓已知网址 |

来源编号的水位单独存在 `sources/.next`，写库和写水位都是同盘原子写（临时文件 + rename），同一目录的「读—改—写」按目录排队——同一步里的工具调用是并发跑的，两个搜索各自读到同一个 `next` 再整文件回写，会让两条来源撞成同一个编号，而引用会静默指向另一个页面。
| `notebook_list` / `notebook_read` / `notebook_write` / `notebook_append` | 会话笔记本。不传 `name` 就是本会话这本；`name` 写项目级笔记 |
| `memory_read` / `memory_write` | 长期记忆。索引有硬上限，细节写 `topics/`；重复的事实（一模一样或被包含）会被跳过 |
| `finish` | 声明完成，附结论和值得长期记住的事实 |

工具结果进上下文前经过 `filter.js`，做的是确定性压缩：去 ANSI、折叠连续空行、相邻重复行只记次数、超长行保头保尾；超预算时按「首段 / 关键行 / 末段」三段保留，关键行分两档取（先报错、拒绝、超时、退出码，再地址、端口和连接状态），形状相同的地址行合并成一行并注明「同类 N 行」；装不下就等距抽，不取开头那几行。省略了多少行写进结果本身，`shell` 的输出也不再在工具层预截断——超预算时整段落盘，缺的行有路径可回。压缩永不把有内容的输出压成空——实测 `netstat` 查 UDP 443 那次按字符砍中间砍成了空，模型据此误判「参数没生效」，多绕两轮。压完仍超过 2500 token 的大结果才花一次模型调用抽事实；模型若答「无关键内容」，就退回工程层的结果，不空手交回去。`read_file` 与 `read_doc` 原样放行，它们本身已按 offset 分段。

`job` 是这套工具里唯一带时间维度的一个：`action=start` 起任务时 stdio 直接落到日志文件（不用管道——父进程一走，管道会把子进程卡死），所以这一步结束之后它还在跑。要不要 `detached` 分平台：Windows 上**不能**用它——`detached` 会给子进程 `DETACHED_PROCESS`，`powershell.exe` 拿不到控制台就立刻退出（实测 52 ms、退出码 0、两个流都空），经 `cmd /c` 能拿到退出码但 PowerShell 的输出进不了继承的句柄，代价是不加 `detached` 时 Node 把子进程放在 kill-on-close 的 job object 里，壳进程结束任务一起结束；POSIX 上反过来**必须**用它，子进程自成进程组，`stop` 才能把命令拉起来的一串一起杀掉。两边共同的边界是「活到壳结束」，要跨壳存活得让命令自己再脱离一次（远程主机用 `nohup`）。`action=wait` 补的是「等」这一维：给 `timeout` 秒和可选的 `until` 关键字，进程退出、日志出现关键字、到点三者哪个先到就返回，并把最后几十行一起带上；到点还没结束时它说明日志多少秒没有增长——卡在某一跳（ssh 握手、等锁、等端口）和「只是慢」由此分得开。`peek` 只读日志最后几十行，`stop` 在 Windows 走 `taskkill /T /F`、在 POSIX 给整个进程组发 `SIGTERM`，登记写在 `.mini/jobs/`。退出码只有在本进程活着时才拿得到；壳重启过就只剩 `process.kill(pid, 0)` 判断进程还在不在，拿不到时 `peek` 如实写「未知」，不猜。

## 环境变量

下表中除模型服务、`MINI_PROVIDER` / `MINI_CONFIG`、`MINI_PORT` / `MINI_HOST` / `MINI_TOKEN` 之外的项，都能在网页设置面板里改（存 `.mini/settings.json`）。设了环境变量就以环境变量为准，面板只做展示并标出来源。

| 变量 | 默认 | 作用 |
| --- | --- | --- |
| `MINI_BASE_URL` / `MINI_API_KEY` / `MINI_MODEL` | — | 模型服务，优先级最高 |
| `MINI_PROVIDER` | `commandcode` | 读 `config.yaml` 里哪个服务商 |
| `MINI_CONFIG` | `~/.minimax/config.yaml` | 模型配置文件路径 |
| `MINI_PORT` | `8787` | 网页界面端口 |
| `MINI_HOST` | `127.0.0.1` | 绑定地址 |
| `MINI_TOKEN` | 空 | 设置后访问需带 `?token=xxx` |
| `MINI_MAX_STEPS` | `50` | 单轮步数上限，到顶强制收尾 |
| `MINI_MAX_WALL_MIN` | `15` | 单轮墙钟预算（分钟），到点进入收尾轮 |
| `MINI_COMPACT_TOKENS` | `40000` | 上下文超过该值压缩一次 |
| `MINI_KEEP_ROUNDS` | `8` | 压缩后保留最近几轮原文 |
| `MINI_NUDGE_AFTER_READONLY` | `8` | 连续只读几步后要求落盘 |
| `MINI_FILTER` | — | 设为 `off` 关闭模型层过滤 |
| `MINI_FILTER_MIN_TOKENS` | `2500` | 超过多少 token 才走模型层过滤 |
| `MINI_FILTER_MAX_CALLS` | `2` | 每轮最多过滤几次 |
| `MINI_APPROVAL_TIMEOUT` | `600000` | 等待「允许」的毫秒数，超时按拒绝处理 |
| `MINI_VISION_MODEL` | `deepseek/deepseek-v4-flash-vision-exp` | 看图模型，也会读 `.mini/vision` |

---

## 部署方案

这个进程能执行 shell、读写任意文件，鉴权只有可选的 `?token=` 参数。默认绑定 `127.0.0.1`，只允许本机访问。

仓库未提供 Dockerfile，云部署方式未验证。

### 本机运行

```bash
npm install
npm run web
# 打开 http://127.0.0.1:8787
```

### Windows 后台常驻

关闭终端窗口后进程会退出。用 `Start-Process` 启动隐藏窗口的进程，日志重定向到文件：

```powershell
Start-Process 'D:\Program Files\nodejs\node.exe' `
  -ArgumentList 'mini/server.js' `
  -WorkingDirectory '你的仓库路径' `
  -RedirectStandardOutput '.mini\server.out.log' `
  -RedirectStandardError  '.mini\server.err.log' `
  -WindowStyle Hidden -PassThru
```

修改代码后需要重启进程：

```powershell
Get-NetTCPConnection -LocalPort 8787 -State Listen |
  Select-Object -ExpandProperty OwningProcess |
  ForEach-Object { Stop-Process -Id $_ -Force }
# 再执行上面的 Start-Process
```

`server.err.log` 被进程占用，用 `Get-Content` 读取。

开机自启：把上面的命令写成 `.ps1`，放入 `shell:startup` 目录（Win+R 输入 `shell:startup` 打开）。

### 局域网访问

```powershell
$env:MINI_HOST='0.0.0.0'; $env:MINI_TOKEN='一段足够长的随机串'; npm run web
```

- 绑定非回环地址时必须设置 `MINI_TOKEN`。未设置时启动会输出警告：同网段的其他机器可以直接执行命令。
- 访问地址为 `http://<本机IP>:8787/?token=<那串>`。token 在 query string 里，会留在浏览器历史记录中。
- 跨网络访问建议用 Tailscale 或 frp 隧道，不要直接把 8787 映射到公网。

### 启动延迟

服务重启后第一个请求存在冷启动。实测 3 次新进程的首个请求耗时 4.3 秒、17.8 秒、14.3 秒，属于上游排队。预热方案未实现，数据记录在 `docs/kernel-perf-plan.md`。

## 有数据支撑的取舍

以下做法都试过并放弃，原因附实测：

- **精简 system prompt / 工具 schema**：同一热进程交错各 4 次，42 token 与 2015 token 的 TTFT 中位数为 13.3 秒和 8.8 秒，样本内方差大于组间差异。
- **轮内回收历史工具输出**：改写历史会打断前缀缓存，实测一次白付 25,289 token。
- **把写入的正文折成占位符**：省下 33% 上下文，但历史里留下「正文可省略」的样本。实跑一次把 26,857 字符写成了 68 字节的占位文件。
- **批量 `read_files`**：模型可以在一个回合里并列多个 `read_file`，单独的批量工具只增加一套 schema。

## 文档

- [`docs/architecture.html`](docs/architecture.html)：架构图与请求构成
- [`docs/kernel-perf-plan.md`](docs/kernel-perf-plan.md)：性能实测数据（往返、TTFT、缓存、模型变体对比）

## 状态

个人在用，接口和文件格式会变。仓库只有一个自检 `npm run selfcheck`，覆盖记忆与笔记本的读写、去重、上限和前缀稳定性；其余验证方式是跑真实任务，数据记录在 `docs/`。
