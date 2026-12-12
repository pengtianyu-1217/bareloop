# bareloop

一个模型、一个循环、几个工具。终端和网页两个界面，都跑在本机。

## 部署

需要 Node 18.17 以上（内核用到 `AbortSignal.any`）。没有 Node：Windows 用 `winget install OpenJS.NodeJS.LTS`；Linux / macOS 用 nvm 或发行版包管理器装，自带的常常偏旧。

有 git 就用一行：

```bash
git clone https://github.com/pengtianyu-1217/bareloop; cd bareloop; npm install
```

没有 git 的话，用 PowerShell 取 zip（装到 `%USERPROFILE%\bareloop-main`）：

```powershell
$z="$env:TEMP\bareloop.zip"; iwr https://codeload.github.com/pengtianyu-1217/bareloop/zip/refs/heads/main -OutFile $z; Expand-Archive $z $env:USERPROFILE -Force; cd "$env:USERPROFILE\bareloop-main"; npm install
```

Linux / macOS 用第一条就够；没有 git 就下载 zip 解压，进目录 `npm install`。

`npm install` 只装 `chalk` 和 `yaml`，无传递依赖。

`bareloop.exe` 和 `bareloop-web.cmd` 是跟着仓库来的编译产物，不用自己编——只有 Windows 能用。Linux / macOS 用 `bareloop.sh`，见下面「启动」。

没有 exe 也能跑：`node mini/index.js`（终端）、`node mini/server.js`（网页）。

### 后台常驻（Windows）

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

### 后台常驻（Linux / macOS）

```bash
cd 你的仓库路径
mkdir -p .mini
nohup node mini/server.js > .mini/server.out.log 2>&1 &
```

开机自启交给 systemd，存成 `~/.config/systemd/user/bareloop.service`（`WorkingDirectory` 和 `ExecStart` 按实际路径改，node 路径用 `which node` 的结果）：

```ini
[Unit]
Description=bareloop web

[Service]
WorkingDirectory=%h/bareloop
ExecStart=/usr/bin/node mini/server.js
Restart=on-failure

[Install]
WantedBy=default.target
```

```bash
systemctl --user enable --now bareloop
```

日志用 `journalctl --user -u bareloop -f` 看。

### 局域网访问

```powershell
$env:MINI_HOST='0.0.0.0'; $env:MINI_TOKEN='一段足够长的随机串'; npm run web
```

Linux / macOS 同一件事：

```bash
MINI_HOST=0.0.0.0 MINI_TOKEN='一段足够长的随机串' npm run web
```

绑非回环地址时要设 `MINI_TOKEN`：没设的话启动只打一句警告，同网段谁都能执行命令。访问地址是 `http://<本机IP>:8787/?token=<那串>`。跨网络访问用 Tailscale 或 frp，别把 8787 直接映射到公网。

## 启动

| 双击 | 得到什么 |
| --- | --- |
| `bareloop.exe` | 终端界面 |
| `bareloop-web.cmd` | 网页界面，浏览器自己打开（默认 http://127.0.0.1:8787） |

命令行等价（Windows）：

```bash
bareloop.exe               # 终端
bareloop.exe web           # 网页，起来后自动开浏览器
bareloop.exe setup         # 重填模型服务
bareloop.exe --dir D:\项目  # 数据写到别处
```

Linux / macOS：

```bash
./bareloop.sh               # 终端
./bareloop.sh web           # 网页，起来后打开浏览器
./bareloop.sh setup         # 重填模型服务
./bareloop.sh --dir ~/项目   # 数据写到别处
```

`bareloop.sh` 和 exe 干的是同一件事：没有配置先问一遍。没有它也能跑：`npm start` / `npm run web`。

端口上已经有一个 bareloop 在跑时，再启动一次只会打开它，不会起第二个。端口和绑定地址用 `MINI_PORT` / `MINI_HOST` 改。

## 配置

第一次启动问三行，填完就不再问：

| 问什么 | 填什么 |
| --- | --- |
| 服务地址 | 供应商给的接口根，形如 `https://api.example.com/v1`。后面那段 `/chat/completions` 程序自己接，别自己加 |
| 密钥 | 那家服务商控制台里发的一串 |
| 模型名 | 供应商文档里的模型 id。要能调工具（tools）、能流式返回，否则跑不起来 |

密钥输入时不回显。三行都填了写进 `.mini/provider.json`（只有本机可读）。

填错了重来，三个办法改的都是这一份：

- `bareloop setup`（Linux / macOS 上是 `./bareloop.sh setup`）：重问一遍，方括号里是现在生效的值，只改要改的那项
- 网页「设置 → 模型服务」
- 删掉 `.mini/provider.json` 再启动，等于从来没配过

本机装过 MiniMax 客户端的话，问的那三行默认值会从它的配置里带出来，一路回车就行。

想把这三项交给启动脚本或容器管，就设 `MINI_BASE_URL`、`MINI_API_KEY`、`MINI_MODEL`，三个都设了连问答都跳过。

其余运行参数——每轮最多跑几步、单轮限时多久、上下文到多长开始压缩、审批档位、外观、单价（折算花费用，选填）——在网页「设置」里改，存 `.mini/settings.json`，下一轮就生效，不用重启。

## 数据在哪

`workspace/`（产物，按天按会话分目录）、`notebook/`（会话笔记）、`memory/`（长期记忆）、`.mini/`（会话、配置、设置）都在程序所在目录，整个文件夹拷走就能接着用；`--dir` 可以把数据写到别处。

---

架构图：`docs/architecture.html`
