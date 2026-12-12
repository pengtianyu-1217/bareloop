# bareloop

在本地运行的终端 / 网页 AI agent：一个模型、一个执行循环、一组工具。默认只监听 `127.0.0.1`，会话、产物和配置都保存在程序目录中。

## 环境要求

- Node.js 18.17 或更高版本（内核使用 `AbortSignal.any`）。
- Windows 可直接双击仓库内的 `bareloop.exe` 启动；Linux / macOS 使用 `bareloop.sh`。
- 也可以跳过启动器，直接用 `node` 运行。

## 安装

```bash
git clone https://github.com/pengtianyu-1217/bareloop
cd bareloop
npm install
```

没有 git 时，下载仓库 ZIP 并解压到任意目录，进入该目录执行 `npm install`。

`npm install` 只安装 `chalk`，没有传递依赖。

## 启动

Windows：

```bat
bareloop.exe                :: 终端界面
bareloop.exe web            :: 网页界面，启动后打开浏览器
bareloop.exe setup          :: 重新配置模型服务
bareloop.exe --dir D:\data  :: 指定数据目录
```

Linux / macOS：

```bash
./bareloop.sh               # 终端界面
./bareloop.sh web           # 网页界面
./bareloop.sh setup         # 重新配置模型服务
./bareloop.sh --dir ~/data  # 指定数据目录
```

不依赖启动器：

```bash
npm start      # 终端界面
npm run web    # 网页界面
```

网页界面默认地址为 `http://127.0.0.1:8787`。若端口上已有实例，启动器会直接打开该地址，不会重复启动。端口和绑定地址用 `MINI_PORT`、`MINI_HOST` 修改。

## 配置

首次启动会依次询问服务地址、密钥和模型，结果写入 `.mini/models.json`（仅当前用户可读）：

| 项目 | 说明 |
| --- | --- |
| 服务地址 | OpenAI 兼容接口的根地址，形如 `https://api.example.com/v1`；程序会追加 `/chat/completions` 和 `/models` |
| 密钥 | 服务商控制台签发的 API key，输入时不回显；本地无鉴权的服务可以留空 |
| 模型名 | 供应商文档中的模型 id，需要支持工具调用和流式返回 |

`bareloop setup` 在填完地址和密钥后会读取 `{服务地址}/models` 并列出模型，输入编号即可选中，读不到时再手动输入模型名。

网页「设置 → 模型」里可以管理多个服务商和模型：左侧列出服务商，点选即编辑；模型列表支持搜索，点「使用」切换当前模型，「拉取模型」会先显示接口返回的清单，勾选后只添加需要的那些。每个模型单独记录上下文窗口、最大输出、单价、是否支持工具调用和能否看图。

终端同样能管理。当前模型常驻在提示符前，切换后立即更新，终端标题也会跟着变：

| 命令 | 作用 |
| --- | --- |
| `/model` | 打开模型选择：输编号直接切，输关键字继续筛，回车取消 |
| `/model <编号 \| 关键字>` | 直接切换；关键字命中多个时进入选择模式 |
| `/model add <id>` | 往当前服务商加一个模型 |
| `/model del <编号>` | 删除模型 |
| `/provider` | 列出服务商，显示地址、密钥和模型数 |
| `/provider add <名称> <地址> [密钥]` | 新增服务商 |
| `/provider set <编号> name= url= key=` | 修改服务商 |
| `/provider test\|fetch\|del <编号>` | 测试连接、拉取模型、删除服务商 |

环境变量优先于 `.mini/models.json`：

| 变量 | 作用 |
| --- | --- |
| `MINI_BASE_URL` | 接口根地址 |
| `MINI_API_KEY` | API key，可留空 |
| `MINI_MODEL` | 模型名 |
| `MINI_PORT` | 网页服务端口，默认 `8787` |
| `MINI_HOST` | 网页服务绑定地址，默认 `127.0.0.1` |
| `MINI_TOKEN` | 网页访问令牌；绑定到非本机地址时应设置 |

其余运行参数在网页「设置」中修改，保存在 `.mini/settings.json`，下一轮生效，无需重启。常用项包括每轮步数、墙钟预算、上下文压缩阈值、审批档位、工具结果过滤、长期记忆开关和视觉模型。

图片随消息一起发送：网页界面可以粘贴、拖入或点「+」添加图片，消息里显示缩略图；终端界面粘贴图片路径（或直接输入路径）也会当成附件。附件存在会话目录里，`read_image` 用来看更早的图片或核对细节。模型在「设置 → 模型」里标了「不能看图」时，图先由视觉模型看一遍，再把描述交给它。

审批档位：

- `auto`：直接执行。
- `confirm`：`shell`、文件写入、笔记本写入和记忆写入需要确认。

模型单价（元 / 百万 token）在网页「设置 → 模型」里按模型填写，仅用于估算花费；不填则只显示 token 用量。

## 数据目录

默认都在启动目录下：

| 目录 | 内容 |
| --- | --- |
| `workspace/` | 产物，按日期和会话分目录 |
| `notebook/` | 会话笔记本，按会话开始时间命名 |
| `memory/` | 长期记忆索引与 `topics/` 主题文件 |
| `.mini/` | 会话日志、模型注册表 `models.json`、运行设置、后台任务登记 |

把整个程序目录复制到另一台机器即可继续使用。`--dir` 只改变数据根目录，不会移动程序文件。

## 目录结构

```text
src/
  index.js          终端入口与交互
  config.js         模型服务、运行设置、审批、平台差异
  util.js           文本、编码、文件系统辅助
  model.js          模型客户端、会话、压缩、记忆
  agent.js          主循环、提示词、策略、用量
  tools.js          工具定义与实现（含文档解析、看图）
  server.js         本地 HTTP 服务
  ui.html           单文件网页界面
test/selfcheck.mjs  自检
test/check.mjs      零依赖语法检查
launcher/bareloop.cs Windows 启动器源码
```

## 开发

```bash
npm test          # 运行自检（等价于 npm run selfcheck）
npm run check     # 对全部源码执行 node --check
```

自检覆盖上下文压缩、记忆上限、后台任务等待、工具分类、会话路径校验、并发日志写入、模型注册表和文档类型判断，不依赖网络。

已提交的 `bareloop.exe` 与 `bareloop-web.cmd` 是 Windows 启动器，直接调用 `src/` 下的入口。业务代码修改后无需重新编译启动器；只有 `launcher/bareloop.cs` 改动时才需要重新编译。

## 已知限制

- `read_doc` 解析 PDF 只支持普通文字层；CID 编码的中文 PDF 会提示另存为 docx。旧版 `.doc` 在 Windows 上依赖本机 Word，在 Linux / macOS 上依赖 LibreOffice。
- 联网搜索使用 Bing 的 RSS 输出，可能返回空结果；已知站点优先使用 `fetch_url`。
- 网页界面默认只监听本机。设置 `MINI_HOST=0.0.0.0` 时会暴露到局域网，应同时设置 `MINI_TOKEN`。
