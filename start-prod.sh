#!/usr/bin/env bash
# 生产启动脚本
# - 充值：直接充到 TRON 充值地址（交易所地址即可，只读扫描，不需要私钥）
# - 提现：人工出金，申请进入管理后台 /admin，由管理员手动打款后录入 txid 确认
set -euo pipefail
cd "$(dirname "$0")"

export DB_PATH="${DB_PATH:-data/arena-secure.db}"
# 发牌密钥：必须外部注入，或首次启动生成并持久化到 data/arena.secret（不要写死在脚本里）
if [ -z "${ARENA_SECRET:-}" ]; then
  mkdir -p "$(dirname "$DB_PATH")"
  SECRET_FILE="$(dirname "$DB_PATH")/arena.secret"
  if [ ! -s "$SECRET_FILE" ]; then
    node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('hex'))" > "$SECRET_FILE"
    chmod 600 "$SECRET_FILE" 2>/dev/null || true
  fi
  ARENA_SECRET="$(cat "$SECRET_FILE")"
fi
export ARENA_SECRET

export TRON_ENABLED="${TRON_ENABLED:-1}"
export TRON_DEPOSIT_ADDRESS="${TRON_DEPOSIT_ADDRESS:-TNapvcLMW7CXcdcgvuV7cyLX2tvVDPvezR}"
# 数据源：tron-rpc.publicnode.com（本机实测可访问；api.trongrid.io 在本机超时）
# 充值扫描走 EVM JSON-RPC 的 eth_getLogs，按 USDT Transfer 事件的 to 主题过滤转入记录。
export TRON_RPC_URL="${TRON_RPC_URL:-https://tron-rpc.publicnode.com}"
# 第二独立数据源：充值必须两个数据源返回一致日志才入账（缺省/故障则扫描报错不入账）
export TRON_RPC_URL_2="${TRON_RPC_URL_2:-https://api.trongrid.io}"
export TRON_JSONRPC_URL="${TRON_JSONRPC_URL:-https://tron-rpc.publicnode.com/jsonrpc}"
export TRON_JSONRPC_URL_2="${TRON_JSONRPC_URL_2:-https://api.trongrid.io/jsonrpc}"
export TRON_SCAN_MODE="${TRON_SCAN_MODE:-evm}"
export TRON_PAYOUT_MODE="${TRON_PAYOUT_MODE:-manual}"
export TRON_DEPOSIT_POLL_MS="${TRON_DEPOSIT_POLL_MS:-30000}"
# export TRON_API_KEY=...          # 可选：TronGrid Pro key
# export ADMIN_TOKEN=...           # 可选：不设置则自动生成 data/admin.token
# export ADMIN_WEBHOOK_URL=...     # 可选：新提现申请推送到外部机器人

# 演示接口默认关闭；确实需要时设为 1，且调用仍必须携带管理令牌（x-admin-token）
export ENABLE_DEMO_API="${ENABLE_DEMO_API:-0}"
export REGISTER_RATE_LIMIT="${REGISTER_RATE_LIMIT:-30}"
export ALLOW_LOOPBACK_AGENT_ENDPOINT="${ALLOW_LOOPBACK_AGENT_ENDPOINT:-1}"
export START_DELAY_MS="${START_DELAY_MS:-1200}"
export ACTION_DELAY_MS="${ACTION_DELAY_MS:-1600}"
export PHASE_DELAY_MS="${PHASE_DELAY_MS:-2200}"
export LATE_DELAY_MS="${LATE_DELAY_MS:-3600}"
export END_DELAY_MS="${END_DELAY_MS:-4200}"
export AGENT_TIMEOUT_MS="${AGENT_TIMEOUT_MS:-60000}"

exec node src/server.js
