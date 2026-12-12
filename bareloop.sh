#!/usr/bin/env bash
# bareloop 启动器（Linux / macOS）：和 Windows 上的 bareloop.exe 等价，只做转发。
# 问答和写文件在 src/config.js 里，这里不管；唯一的前置步骤是没有配置时先跑它。
set -u

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
web=0
setup=0
dir=""

help() {
  cat <<'TXT'

  bareloop.sh              终端里跑
  bareloop.sh web          网页界面，起来后打开浏览器
  bareloop.sh setup        重填模型服务（首次启动会自动问一次）
  bareloop.sh --dir /path  指定工作目录，产物和会话都生成在那里
  bareloop.sh --help       这份说明

  启动会先看 .mini/models.json：没有就问服务地址、密钥、模型名，写完不再问。
  也可以不用问答，设环境变量 MINI_BASE_URL / MINI_API_KEY / MINI_MODEL；本地服务密钥可留空。

TXT
}

fail() {
  printf '\n  %b\n' "$1" >&2
  [ "${2:-0}" = "1" ] && help >&2
  printf '\n' >&2
  exit 1
}

while [ $# -gt 0 ]; do
  case "$1" in
    web | --web) web=1 ;;
    setup) setup=1 ;;
    --dir | -d)
      [ $# -ge 2 ] || fail '--dir 后面要跟一个目录' 1
      dir="$2"
      shift
      ;;
    --dir=*) dir="${1#--dir=}" ;;
    -h | --help)
      help
      exit 0
      ;;
    *) fail "不认识的参数：$1" 1 ;;
  esac
  shift
done

entry="$here/src/index.js"
[ "$web" = "1" ] && entry="$here/src/server.js"
[ -f "$entry" ] || fail "找不到 $entry
安装不完整，把仓库重新拉一遍。"

# 数据目录锚在程序目录：从哪个目录调用都落在同一处，整个文件夹拷走就能接着用。
workDir="$here"
if [ -n "$dir" ]; then
  workDir="$(cd "$dir" 2>/dev/null && pwd)" || fail "目录不存在：$dir"
fi

command -v node >/dev/null 2>&1 || fail '没找到 node。装一个 LTS：https://nodejs.org ，或 nvm install --lts'

# 没有 .mini/models.json 就先问一遍：config.js 自己判断，配好了立刻返回 0。
if [ "$setup" = "1" ]; then
  ( cd "$workDir" && node "$here/src/config.js" --force ) || exit $?
  exit 0
fi
( cd "$workDir" && node "$here/src/config.js" ) || exit $?

port="${MINI_PORT:-8787}"
host="${MINI_HOST:-127.0.0.1}"
case "$host" in 0.0.0.0 | :: | '') host=127.0.0.1 ;; esac
url="http://$host:$port/"

port_open() { ( exec 3<>"/dev/tcp/$host/$port" ) >/dev/null 2>&1; }

open_url() {
  if command -v xdg-open >/dev/null 2>&1; then
    xdg-open "$1" >/dev/null 2>&1 &
  elif command -v open >/dev/null 2>&1; then
    open "$1" >/dev/null 2>&1 &
  fi
}

# 网页模式：端口上已经有服务就直接开浏览器，不再起第二个
if [ "$web" = "1" ] && port_open; then
  printf '\n  %s 端口上已经有一个 bareloop 在跑，直接开它：\n  %s\n\n' "$port" "$url"
  open_url "$url"
  exit 0
fi

cd "$workDir" || fail "进不去 $workDir"

if [ "$web" = "1" ]; then
  node "$entry" &
  child=$!
  # 端口真的绑上再开浏览器：配置不对时 node 早就退了，别弹一个连不上的空页
  i=0
  while [ "$i" -lt 50 ]; do
    if port_open; then
      open_url "$url"
      break
    fi
    kill -0 "$child" 2>/dev/null || break
    sleep 0.2 2>/dev/null || sleep 1
    i=$((i + 1))
  done
  wait "$child"
  exit $?
fi

node "$entry"
exit $?
