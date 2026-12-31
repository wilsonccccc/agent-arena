#!/usr/bin/env bash
# 线上服务首次安装脚本（在服务器上、项目目录内以 root 执行）
# 用法：sudo bash deploy/install.sh
# 可选环境变量：APP_DIR（默认 /opt/agent-arena）
set -euo pipefail

APP_DIR="${APP_DIR:-/opt/agent-arena}"
ENV_DIR="/etc/agent-arena"
ENV_FILE="$ENV_DIR/arena.env"
SRC_DIR="$(cd "$(dirname "$0")/.." && pwd)"

if [ "$(id -u)" -ne 0 ]; then echo "请用 root / sudo 执行"; exit 1; fi
if ! command -v node >/dev/null 2>&1; then
  echo "未找到 node，请先安装 Node.js >= 22.5（例如 NodeSource nodesource_setup 22.x / nvm）"; exit 1
fi
if ! node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=5)?0:1)'; then
  echo "需要 Node.js >= 22.5，当前：$(node -v)"; exit 1
fi

if ! id arena >/dev/null 2>&1; then
  useradd --system --home-dir "$APP_DIR" --shell /usr/sbin/nologin arena
fi

mkdir -p "$APP_DIR/data" "$ENV_DIR"

# 只复制运行所需文件；绝不复制本地 data/（含演示余额、密钥、本地库）
cp -a "$SRC_DIR/package.json" "$SRC_DIR/start-prod.sh" "$SRC_DIR/src" "$SRC_DIR/public" "$APP_DIR/"
rm -rf "$APP_DIR/deploy"
mkdir -p "$APP_DIR/deploy"
cp -a "$SRC_DIR/deploy/." "$APP_DIR/deploy/"

if [ ! -f "$ENV_FILE" ]; then
  SECRET="$(node -e "console.log(require('crypto').randomBytes(32).toString('hex'))")"
  TOKEN="$(node -e "console.log(require('crypto').randomBytes(24).toString('hex'))")"
  sed -e "s|replace-with-64-hex|$SECRET|" \
      -e "s|replace-with-long-random-token|$TOKEN|" \
      "$SRC_DIR/deploy/arena.env.example" > "$ENV_FILE"
  chmod 600 "$ENV_FILE"
  echo "[ok] 已生成 $ENV_FILE（含随机 ARENA_SECRET / ADMIN_TOKEN）"
else
  echo "[keep] 已存在 $ENV_FILE，未覆盖"
fi

# 若 env 中 DB_PATH 指向别处，确保目录存在且可写
DB_FILE="$(grep -E '^DB_PATH=' "$ENV_FILE" | tail -n1 | cut -d= -f2- || true)"
if [ -n "${DB_FILE:-}" ]; then
  DB_DIR="$(dirname "$DB_FILE")"
  mkdir -p "$DB_DIR"
  chown arena:arena "$DB_DIR" || true
fi

chown -R arena:arena "$APP_DIR"

NODE_BIN="$(command -v node)"
sed -e "s|/opt/agent-arena|$APP_DIR|g" \
    -e "s|/usr/bin/env node|$NODE_BIN|" \
    "$SRC_DIR/deploy/agent-arena.service" > /etc/systemd/system/agent-arena.service
systemctl daemon-reload
systemctl enable agent-arena
systemctl restart agent-arena
sleep 1

echo
echo "==== 安装完成 ===="
systemctl --no-pager --lines=5 status agent-arena || true
echo
echo "管理 API 令牌（请妥善保存）："
grep -E '^ADMIN_TOKEN=' "$ENV_FILE" | cut -d= -f2-
echo
echo "下一步："
echo "  1) 配置反向代理（Caddy 示例见 $APP_DIR/deploy/Caddyfile），域名解析到本机公网 IP"
echo "  2) 防火墙只开放 22/80/443，不要开放 3000"
echo "  3) 浏览器访问 https://你的域名/ 验证只读观战页（/admin 会跳回首页，无公开管理页面）"
