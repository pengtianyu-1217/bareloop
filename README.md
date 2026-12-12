# bareloop

一个模型、一个循环、几个工具。终端和网页两个界面，都跑在本机。

## 部署

需要 Node 18.17 以上（内核用到 `AbortSignal.any`）。没有的话：`winget install OpenJS.NodeJS.LTS`

有 git 就用一行：

```bash
git clone https://github.com/pengtianyu-1217/bareloop; cd bareloop; npm install
```

没有 git 的话，用 PowerShell 取 zip（装到 `%USERPROFILE%\bareloop-main`）：

```powershell
$z="$env:TEMP\bareloop.zip"; iwr https://codeload.github.com/pengtianyu-1217/bareloop/zip/refs/heads/main -OutFile $z; Expand-Archive $z $env:USERPROFILE -Force; cd "$env:USERPROFILE\bareloop-main"; npm install
```

`bareloop.exe` 和 `bareloop-web.cmd` 跟着仓库一起来，是提交进去的编译产物，不用自己编。`npm install` 只装 `chalk` 和 `yaml`，无传递依赖。

没有 exe 也能跑：`node mini/index.js`（终端）、`node mini/server.js`（网页）。

### Windows 后台常驻

关掉窗口进程就没了。用隐藏窗口起，日志落到 `.mini/`：

```powershell
cd 你的仓库路径
New-Item -ItemType Directory .mini -Force | Out-Null
Start-Process 'C:\Program Files\nodejs\node.exe' `
  -ArgumentList 'mini\server.js' `
  -WorkingDirectory "$PWD" `
  -RedirectStandardOutput "$PWD\.mini\server.out.log" `
  -RedirectStandardError  "$PWD\.mini\server.err.log" `
  -WindowStyle Hidden
```

日志用 `Get-Content .mini\server.err.log` 看（进程占着这个文件，不能删也不能改）。

开机自启：把上面这段存成 `.ps1` 放进 `shell:startup`（Win+R 输入 `shell:startup` 打开）。

### 局域网访问

```powershell
$env:MINI_HOST='0.0.0.0'; $env:MINI_TOKEN='一段足够长的随机串'; npm run web
```

绑非回环地址时要设 `MINI_TOKEN`：没设的话启动只打一句警告，同网段谁都能执行命令。访问地址是 `http://<本机IP>:8787/?token=<那串>`。跨网络访问用 Tailscale 或 frp，别把 8787 直接映射到公网。

## 启动

| 双击 | 得到什么 |
| --- | --- |
| `bareloop.exe` | 终端界面 |
| `bareloop-web.cmd` | 网页界面，浏览器自己打开（默认 http://127.0.0.1:8787） |

命令行等价：

```bash
bareloop.exe               # 终端
bareloop.exe web           # 网页，起来后自动开浏览器
bareloop.exe setup         # 重填模型服务
bareloop.exe --dir D:\项目  # 数据写到别处
```

端口上已经有一个 bareloop 在跑时，再双击只会打开它，不会起第二个。端口和绑定地址用 `MINI_PORT` / `MINI_HOST` 改。

## 配置

第一次启动会问三行——服务地址、密钥、模型名（密钥输入不回显）——写进 `.mini/provider.json`，以后直接进，不再问。

改配置三个入口，改的都是这份文件：

- `bareloop setup`：重问一遍，方括号里是现在生效的值，只改想改的那项
- 网页「设置 → 模型服务」
- 删掉 `.mini/provider.json` 再启动

模型服务要兼容 OpenAI 的 `/chat/completions`，并且支持 `tools` 调用和流式返回。

**环境变量优先于文件**：`MINI_BASE_URL` / `MINI_API_KEY` / `MINI_MODEL` 三个都设了就按环境变量走，也不再问。适合写进启动脚本或容器。

**沿用本机 MiniMax 配置**：还没有 `.mini/provider.json` 时，问答的默认值取 `~/.minimax/config.yaml` 里 `custom_provider` 下的一段（`MINI_PROVIDER` 指定哪一段，默认 `commandcode`；`MINI_CONFIG` 改配置文件路径）。回车采用，也可以手填覆盖。

其余运行参数（步数上限、墙钟、压缩线、审批档位、单价、外观）在网页设置面板里改，存 `.mini/settings.json`，环境变量优先，范围见 `mini/settings.js`。

## 数据在哪

`workspace/`（产物，按天按会话分目录）、`notebook/`（会话笔记）、`memory/`（长期记忆）、`.mini/`（会话、配置、设置）都在程序所在目录，整个文件夹拷走就能接着用；`--dir` 可以把数据写到别处。

---

架构图：`docs/architecture.html`
