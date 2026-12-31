#!/usr/bin/env bash
# SQLite 一致性热备份（WAL 模式下也安全），并清理 14 天前的备份
# crontab 示例：15 4 * * * DB_PATH=/opt/agent-arena/data/arena-prod.db /opt/agent-arena/deploy/backup.sh >> /var/log/agent-arena-backup.log 2>&1
set -euo pipefail

DB="${DB_PATH:-/opt/agent-arena/data/arena-prod.db}"
DEST="${BACKUP_DIR:-/opt/agent-arena/backups}"
STAMP="$(date +%Y%m%d-%H%M%S)"
OUT="$DEST/arena-$STAMP.db"
NODE_BIN="${NODE_BIN:-$(command -v node || true)}"
if [ -z "$NODE_BIN" ]; then echo "node not found (cron 环境请设置 NODE_BIN=/path/to/node)"; exit 1; fi

mkdir -p "$DEST"
"$NODE_BIN" --input-type=module - "$DB" "$OUT" <<'EOF'
import { DatabaseSync } from 'node:sqlite';
const [src, dst] = process.argv.slice(2);
const db = new DatabaseSync(src, { readOnly: true });
db.exec(`VACUUM INTO '${dst.replace(/'/g, "''")}'`);
EOF
find "$DEST" -name 'arena-*.db' -mtime +14 -delete
echo "backup written: $OUT"
