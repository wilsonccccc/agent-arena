#!/usr/bin/env bash
# Agent Arena 上线前自检（在服务器上以 root 执行）
# 用法：sudo bash /opt/agent-arena/deploy/preflight.sh
# 只读检查：不改配置、不下单、不触发资金操作；有任何 FAIL 时退出码为 1。
set -uo pipefail

ENV_FILE="${ENV_FILE:-/etc/agent-arena/arena.env}"
APP_DIR="${APP_DIR:-/opt/agent-arena}"
SYSTEMD_UNIT="${SYSTEMD_UNIT:-agent-arena}"
PASS=0; WARN=0; FAIL=0
ok()   { PASS=$((PASS+1)); printf '  [PASS] %s\n' "$*"; }
warn() { WARN=$((WARN+1)); printf '  [WARN] %s\n' "$*"; }
fail() { FAIL=$((FAIL+1)); printf '  [FAIL] %s\n' "$*"; }
section() { printf '\n== %s ==\n' "$*"; }

if [ "$(id -u)" -ne 0 ] && [ "${PREFLIGHT_ALLOW_NONROOT:-0}" != "1" ]; then
  echo "请用 root / sudo 执行（需要读取 600 权限的 $ENV_FILE）" >&2
  exit 2
fi

section "环境文件与格式"
if [ ! -f "$ENV_FILE" ]; then
  echo "  [FAIL] 未找到 $ENV_FILE，请先运行 deploy/install.sh" >&2
  exit 1
fi
PERM="$(stat -c '%a' "$ENV_FILE" 2>/dev/null || echo '')"
if [ "$PERM" = "600" ] || [ "$PERM" = "400" ]; then ok "权限 $PERM"; else warn "权限为 ${PERM:-未知}，建议 600"; fi

declare -A ENV
BAD_COMMENT=0
while IFS= read -r line || [ -n "$line" ]; do
  line="${line%$'\r'}"
  [[ -z "$line" || "$line" =~ ^[[:space:]]*# || "$line" =~ ^[[:space:]]*\; ]] && continue
  if [[ "$line" != *=* ]]; then warn "忽略无效行：${line:0:24}..."; continue; fi
  key="${line%%=*}"
  val="${line#*=}"
  if [[ "$val" =~ [[:space:]]# ]]; then
    warn "$key 的值里有行内注释（systemd EnvironmentFile 不支持行内注释，会当成值的一部分）"
    BAD_COMMENT=1
  fi
  # 去掉首尾单/双引号（systemd 会剥离成对引号）
  if [[ "$val" =~ ^\".*\"$ ]]; then val="${val:1:${#val}-2}"; fi
  if [[ "$val" =~ ^\'.*\'$ ]]; then val="${val:1:${#val}-2}"; fi
  ENV["$key"]="$val"
done < "$ENV_FILE"
[ "$BAD_COMMENT" -eq 0 ] && ok "无行内注释"
get() { printf '%s' "${ENV[$1]:-}"; }

section "基础运行环境"
if command -v node >/dev/null 2>&1; then
  NODE_VER="$(node -v)"
  if node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=5)?0:1)'; then
    ok "Node $NODE_VER >= 22.5"
  else
    fail "Node 版本过低：$NODE_VER（需要 >= 22.5）"
  fi
else
  fail "未找到 node"
fi
if command -v curl >/dev/null 2>&1; then ok "curl 可用"; else warn "未找到 curl，部分检查会跳过"; fi
if [ -d "$APP_DIR/src" ]; then ok "代码目录 $APP_DIR"; else fail "未找到代码目录 $APP_DIR/src"; fi
if [ -f "$APP_DIR/src/tron-crypto.js" ]; then ok "版本 1.0.9+（存在 tron-crypto.js）"; else fail "代码缺少 src/tron-crypto.js，疑似旧版本"; fi

section "安全配置"
HOST_VAL="$(get HOST)"
[ "$HOST_VAL" = "127.0.0.1" ] || [ "$HOST_VAL" = "::1" ] && ok "HOST=$HOST_VAL（仅回环）" || fail "HOST=${HOST_VAL:-未设置}，生产必须为 127.0.0.1"
[ "$(get TRUST_PROXY)" = "1" ] && ok "TRUST_PROXY=1" || fail "TRUST_PROXY 必须为 1（反向代理后否则所有观众视为同一 IP）"
PUB="$(get PUBLIC_ORIGIN)"
case "$PUB" in
  https://*arena.example.com*) fail "PUBLIC_ORIGIN 仍是示例地址：$PUB" ;;
  https://*) ok "PUBLIC_ORIGIN=$PUB" ;;
  *) fail "PUBLIC_ORIGIN=${PUB:-未设置}，必须为 https:// 真实域名" ;;
esac
[ "$(get ENABLE_DEMO_API)" = "0" ] && ok "ENABLE_DEMO_API=0" || fail "ENABLE_DEMO_API 必须为 0"
[ "$(get ALLOW_LOOPBACK_AGENT_ENDPOINT)" = "0" ] && ok "ALLOW_LOOPBACK_AGENT_ENDPOINT=0" || fail "ALLOW_LOOPBACK_AGENT_ENDPOINT 必须为 0"
SECRET="$(get ARENA_SECRET)"
if [[ "$SECRET" =~ ^[0-9a-fA-F]{64}$ && "$SECRET" != "replace-with-64-hex" ]]; then ok "ARENA_SECRET 为 64 位十六进制"; else fail "ARENA_SECRET 未设置为强随机 64 位 hex"; fi
ADMIN="$(get ADMIN_TOKEN)"
if [ "${#ADMIN}" -ge 32 ] && [ "$ADMIN" != "replace-with-long-random-token" ]; then ok "ADMIN_TOKEN 长度 ${#ADMIN}"; else fail "ADMIN_TOKEN 过短或仍为占位符（建议 >= 32 字符随机）"; fi

section "TRON 充值 / 提现"
[ "$(get TRON_ENABLED)" = "1" ] && ok "TRON_ENABLED=1" || fail "TRON_ENABLED 必须为 1"
DEP="$(get TRON_DEPOSIT_ADDRESS)"
if [[ "$DEP" =~ ^T[1-9A-HJ-NP-Za-km-z]{33}$ ]]; then ok "TRON_DEPOSIT_ADDRESS 格式有效（$DEP）"; else fail "TRON_DEPOSIT_ADDRESS 格式无效：${DEP:-未设置}"; fi
[ "$(get TRON_PAYOUT_MODE)" = "manual" ] && ok "TRON_PAYOUT_MODE=manual" || warn "TRON_PAYOUT_MODE=$(get TRON_PAYOUT_MODE)，上线首期建议 manual"
MODE="$(get TRON_SCAN_MODE)"
MODE="${MODE:-evm}"
case "$MODE" in evm|rest) ok "TRON_SCAN_MODE=$MODE" ;; *) fail "TRON_SCAN_MODE 只能是 evm 或 rest" ;; esac
CONF="$(get TRON_MIN_CONFIRMATIONS)"
if [[ "$CONF" =~ ^[0-9]+$ ]] && [ "$CONF" -ge 19 ]; then ok "TRON_MIN_CONFIRMATIONS=$CONF"; else warn "TRON_MIN_CONFIRMATIONS=${CONF:-默认 19}，建议 >= 19"; fi

if [ "$MODE" = "evm" ]; then
  U1="$(get TRON_JSONRPC_URL)"; U2="$(get TRON_JSONRPC_URL_2)"
  URL_LABEL="EVM JSON-RPC"
else
  U1="$(get TRON_RPC_URL)"; U2="$(get TRON_RPC_URL_2)"
  URL_LABEL="REST"
fi
if [ -z "$U1" ] || [ -z "$U2" ]; then
  fail "$URL_LABEL 数据源不完整（需要主源与第二源；双源一致才入账）"
elif [ "$U1" = "$U2" ]; then
  fail "$URL_LABEL 第二数据源与主源相同（必须两个独立数据源）"
else
  ok "$URL_LABEL 主源：$U1"
  ok "$URL_LABEL 第二源：$U2"
fi

if command -v curl >/dev/null 2>&1; then
  section "链上数据源连通性（服务器本机）"
  check_rpc() {
    local url="$1" label="$2" re
    [ -z "$url" ] && return 0
    if [ "$MODE" = "evm" ]; then
      re='^0x[0-9a-fA-F]+$'
      local resp
      resp="$(curl -sS -m 12 -H 'content-type: application/json' \
        --data '{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","params":[]}' "$url" 2>/dev/null || true)"
      local result
      result="$(printf '%s' "$resp" | sed -n 's/.*"result"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')"
      if [[ "$result" =~ $re ]]; then ok "$label 可达（head=$result）"; else fail "$label 不可用或返回异常：${resp:0:120}"; fi
    else
      local code
      code="$(curl -sS -m 12 -o /dev/null -w '%{http_code}' "$url/wallets/${DEP}/transactions/trc20?limit=1" 2>/dev/null || true)"
      if [ "$code" = "200" ]; then ok "$label 可达"; else fail "$label 不可用（HTTP ${code:-000}）"; fi
    fi
  }
  check_rpc "$U1" "主源"
  check_rpc "$U2" "第二源"
fi

section "服务与探针"
if command -v systemctl >/dev/null 2>&1; then
  if systemctl is-active --quiet "$SYSTEMD_UNIT"; then ok "systemd $SYSTEMD_UNIT active"; else fail "systemd $SYSTEMD_UNIT 未运行"; fi
else
  warn "未找到 systemctl（非 systemd 环境？）"
fi
PORT_VAL="$(get PORT)"; PORT_VAL="${PORT_VAL:-3000}"
if command -v curl >/dev/null 2>&1; then
  HEALTH="$(curl -sS -m 8 "http://127.0.0.1:${PORT_VAL}/health" 2>/dev/null || true)"
  if [ -n "$HEALTH" ] && printf '%s' "$HEALTH" | grep -q '"ok":true'; then
    ok "本机 /health 正常"
    printf '%s' "$HEALTH" | grep -q '"db":"ok"' && ok "db=ok" || fail "db 状态异常：${HEALTH:0:160}"
    ERR="$(printf '%s' "$HEALTH" | sed -n 's/.*"last_scan_error":\([^,}]*\).*/\1/p')"
    if [ "$ERR" = "null" ] || [ -z "$ERR" ]; then ok "扫描无错误（last_scan_error=null）"; else warn "last_scan_error=${ERR:0:120}（启动初期可能尚未完成首轮扫描）"; fi
  else
    fail "本机 /health 异常：${HEALTH:0:160}"
  fi
  if command -v node >/dev/null 2>&1; then
    CFG="$(curl -sS -m 8 "http://127.0.0.1:${PORT_VAL}/api/wallet/config" 2>/dev/null || true)"
    if printf '%s' "$CFG" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);process.exit(j.enabled===true&&j.cross_source_verification===true&&Array.isArray(j.data_sources)&&j.data_sources.length>=2&&j.bind_proof&&j.bind_proof.required===true?0:1)}catch{process.exit(1)}})'; then
      ok "wallet/config：enabled、双源、bind_proof.required 均生效"
    else
      fail "wallet/config 校验失败：${CFG:0:200}"
    fi
  fi
  DEMO_CODE="$(curl -sS -m 8 -o /dev/null -w '%{http_code}' -X POST "http://127.0.0.1:${PORT_VAL}/api/demo/start" 2>/dev/null || true)"
  case "$DEMO_CODE" in 403|404) ok "演示入口已关闭（POST /api/demo/start -> $DEMO_CODE）" ;; *) fail "演示入口未关闭（POST /api/demo/start -> ${DEMO_CODE:-000}，应为 403/404）" ;; esac
fi

if command -v ss >/dev/null 2>&1; then
  if ss -ltn 2>/dev/null | grep -E "[:.]${PORT_VAL}[[:space:]]" | grep -vqE "127\.0\.0\.1:${PORT_VAL}|\[::1\]:${PORT_VAL}"; then
    warn "端口 ${PORT_VAL} 可能监听在非回环地址，请确认防火墙未放行且 HOST=127.0.0.1"
  else
    ok "端口 ${PORT_VAL} 仅本机监听（或未检测到对外监听）"
  fi
fi
if command -v systemctl >/dev/null 2>&1 && { systemctl is-active --quiet caddy 2>/dev/null || systemctl is-active --quiet nginx 2>/dev/null; }; then ok "反向代理（caddy/nginx）运行中"; else warn "未检测到运行中的 caddy/nginx，请确认 HTTPS 反向代理已配置"; fi

section "磁盘与备份"
DBF="$(get DB_PATH)"; DBDIR="$(dirname "${DBF:-/opt/agent-arena/data/arena-prod.db}")"
if [ -d "$DBDIR" ]; then
  AVAIL_MB="$(df -Pm "$DBDIR" 2>/dev/null | awk 'NR==2{print $4}')"
  if [ "${AVAIL_MB:-0}" -ge 2048 ]; then ok "数据目录可用空间 ${AVAIL_MB}MB"; else warn "数据目录可用空间仅 ${AVAIL_MB:-?}MB（建议 >= 2GB）"; fi
else
  fail "数据目录不存在：$DBDIR"
fi
if crontab -l 2>/dev/null | grep -q 'backup\.sh'; then ok "root crontab 已配置 backup.sh"; else warn "未在 root crontab 发现 backup.sh，请按 GO-LIVE.md 配置每日备份"; fi
if [ -d "${APP_DIR}/backups" ]; then ok "备份目录 ${APP_DIR}/backups 存在"; else warn "备份目录 ${APP_DIR}/backups 尚未创建"; fi

printf '\n================ 自检汇总 ================\n'
printf 'PASS=%d  WARN=%d  FAIL=%d\n' "$PASS" "$WARN" "$FAIL"
if [ "$FAIL" -gt 0 ]; then
  echo "存在 FAIL，请修复后重跑本脚本；WARN 项请逐条确认。"
  exit 1
fi
echo "自检通过（WARN 项请人工确认）。下一步：按 deploy/GO-LIVE.md 做真实小额充提验证。"
