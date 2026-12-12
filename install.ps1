# bareloop 一条命令安装：取源码、装依赖、编译启动器、写进用户 PATH。
# 远程安装要「先下载再执行」，别用 irm | iex：这个文件带 UTF-8 BOM，pipe 给 iex 会把 BOM 当成命令名，param() 也就不生效了。
# 用法（本地有源码时）：
#   powershell -ExecutionPolicy Bypass -File .\install.ps1
# 可选参数：-Dir <安装目录> -NoPath -Local（用当前目录的源码，不下载）
param(
  [string]$Dir = (Join-Path $env:LOCALAPPDATA 'bareloop'),
  [switch]$NoPath,
  [switch]$Local
)

$ErrorActionPreference = 'Stop'
try { $OutputEncoding = [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch { }

$repo = 'pengtianyu-1217/bareloop'
$branch = 'main'

function Say($t) { Write-Host $t }
function Warn($t) { Write-Host ('  ⚠ ' + $t) -ForegroundColor Yellow }
function Die($t) { Write-Host ''; Write-Host ('  ✗ ' + $t) -ForegroundColor Red; Write-Host ''; exit 1 }

Say ''
Say '  bareloop 安装'
Say '  ' + ('─' * 46)

# ── 1. Node ──────────────────────────────────────────────────
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) { Die '没找到 node。装一个 LTS 版本：winget install OpenJS.NodeJS.LTS，装完重开一个窗口再跑这条命令。' }
$ver = (& node -v).Trim()
$verNum = $ver.TrimStart('v')
$parts = $verNum.Split('.')
$major = 0; $minor = 0
[void][int]::TryParse($parts[0], [ref]$major)
if ($parts.Length -gt 1) { [void][int]::TryParse($parts[1], [ref]$minor) }
if ($major -lt 18 -or ($major -eq 18 -and $minor -lt 17)) { Die ('Node 版本太低（' + $ver + '），内核用到 AbortSignal.any，要 18.17 以上。') }
Say ('  Node    ' + $ver + '  ' + $nodeCmd.Source)

# ── 2. 取源码 ────────────────────────────────────────────────
$tmp = Join-Path ([IO.Path]::GetTempPath()) ('bareloop-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp -Force | Out-Null
if ($Local) {
  $src = $PSScriptRoot
  if (-not $src) { $src = (Get-Location).Path }
  Say ('  源码    ' + $src + '（本地）')
} else {
  $zip = Join-Path $tmp 'src.zip'
  $url = 'https://codeload.github.com/' + $repo + '/zip/refs/heads/' + $branch
  Say ('  下载    ' + $url)
  try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    Invoke-WebRequest -Uri $url -OutFile $zip -UseBasicParsing
  } catch { Die ('下载失败：' + $_.Exception.Message) }
  Expand-Archive -Path $zip -DestinationPath $tmp -Force
  $src = Join-Path $tmp ('bareloop-' + $branch)
  if (-not (Test-Path $src)) {
    $d = Get-ChildItem $tmp -Directory -Force | Select-Object -First 1
    if (-not $d) { Die '压缩包里没有目录，下载可能坏了。' }
    $src = $d.FullName
  }
}

# ── 3. 铺到安装目录（覆盖代码，保留运行期数据）───────────────
$fresh = -not (Test-Path (Join-Path $Dir 'mini'))
New-Item -ItemType Directory -Path $Dir -Force | Out-Null
if ($src.TrimEnd('\') -ne $Dir.TrimEnd('\')) {
  # 只搬仓库内容。下载来的包里本来就没有这些东西，但 -Local 从工作副本装时会有：
  # 运行期数据不能覆盖、依赖由 npm 自己装、.git 没必要带
  $skip = @('.git', 'node_modules', '.mini', 'workspace', 'notebook', 'memory', 'eval')
  Get-ChildItem -LiteralPath $src -Force |
    Where-Object { $skip -notcontains $_.Name -and -not $_.Name.StartsWith('tmp-') -and $_.Extension -ne '.log' } |
    ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination $Dir -Recurse -Force }
}
Say ('  目录    ' + $Dir + $(if ($fresh) { '（新装）' } else { '（更新，运行期数据保留）' }))

# ── 4. 依赖 ──────────────────────────────────────────────────
Push-Location $Dir
try {
  & npm install --omit=dev --no-audit --fund=false --loglevel=error
  if ($LASTEXITCODE -ne 0) { Pop-Location; Die 'npm install 失败，检查网络或代理后重试。' }
} catch { Pop-Location; Die ('npm install 失败：' + $_.Exception.Message) }
Pop-Location
Say '  依赖    chalk + yaml（无传递依赖）'

# ── 5. 编译启动器 ────────────────────────────────────────────
$csFile = Join-Path $Dir (Join-Path 'launcher' 'bareloop.cs')
$exe = Join-Path $Dir 'bareloop.exe'
$csc = @(
  'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe',
  'C:\Windows\Microsoft.NET\Framework\v4.0.30319\csc.exe'
) | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not (Test-Path $csFile)) {
  Warn '包里没有 launcher/bareloop.cs，跳过启动器；可以先用 node mini/index.js'
} elseif (-not $csc) {
  Warn '没找到 csc.exe（.NET Framework 4 自带），跳过启动器；可以先用 node mini/index.js'
} else {
  $log = & $csc /nologo /target:exe /codepage:65001 /out:$exe /r:System.Management.dll $csFile 2>&1
  if ($LASTEXITCODE -ne 0 -or -not (Test-Path $exe)) {
    Warn '启动器编译失败，先用 node mini/index.js'
    if ($log) { $log | ForEach-Object { Say ('    ' + $_) } }
  } else {
    Say ('  启动器  ' + $exe + '  ' + [math]::Round((Get-Item $exe).Length / 1KB) + ' KB')
  }
}

# ── 6. PATH ──────────────────────────────────────────────────
if ($NoPath) {
  Say '  PATH    按 -NoPath 跳过'
} else {
  $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  $entries = @()
  if ($userPath) { $entries = @($userPath.Split(';') | Where-Object { $_.Trim() -ne '' }) }
  $exists = $entries | Where-Object { $_.TrimEnd('\') -ieq $Dir.TrimEnd('\') }
  if ($exists) {
    Say '  PATH    已经有了'
  } else {
    [Environment]::SetEnvironmentVariable('Path', (($entries + $Dir) -join ';'), 'User')
    Say '  PATH    已加进用户 PATH（新开的窗口生效）'
  }
  if (($env:Path.Split(';') | Where-Object { $_.TrimEnd('\') -ieq $Dir.TrimEnd('\') }).Count -eq 0) {
    $env:Path = $env:Path + ';' + $Dir
  }
}

# ── 收尾 ────────────────────────────────────────────────────
if (Test-Path $tmp) { Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue }
Say ''
Say '  装好了。'
Say ''
Say '    bareloop              终端里跑'
Say '    bareloop web          网页界面，起来后自动开浏览器'
Say '    bareloop --dir D:\项目  指定工作目录（产物与会话都生成在那里）'
Say ''
if (-not (Test-Path (Join-Path $Dir (Join-Path '.mini' 'provider.json')))) {
  Say '  第一次用还要配模型，三选一：'
  Say '    1) 设环境变量 MINI_BASE_URL / MINI_API_KEY / MINI_MODEL'
  Say '    2) 起 bareloop web，在设置面板「模型服务」里填'
  Say '    3) 读 ~/.minimax/config.yaml 里的 custom_provider'
  Say '  仓库里没有任何密钥，这一步躲不开。模型要支持 tools 调用和流式返回。'
  Say ''
}
