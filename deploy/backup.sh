#!/usr/bin/env bash
#
# 数据库备份脚本。SQLite 推荐用 .backup 命令，可在服务运行中安全复制。
#
# 用法：sudo bash deploy/backup.sh
# 定时任务（每天 3 点）：
#   0 3 * * * /usr/bin/bash /opt/morrow-calendar/deploy/backup.sh >> /var/log/morrow-calendar/backup.log 2>&1
#
set -euo pipefail

umask 077

# Explicit DB_PATH wins; DATA_DIR is the backwards-compatible directory default.
DB_PATH="${DB_PATH:-${DATA_DIR:-/var/lib/morrow-calendar}/calendar.db}"
BACKUP_DIR="${BACKUP_DIR:-/var/backups/morrow-calendar}"
KEEP_DAYS="${KEEP_DAYS:-30}"
STAMP="$(date +%Y%m%d-%H%M%S)"

[[ "$KEEP_DAYS" =~ ^[0-9]+$ ]] || { echo 'KEEP_DAYS must be a non-negative integer' >&2; exit 1; }
[ -f "$DB_PATH" ] && [ -s "$DB_PATH" ] || { echo "Database missing or empty: $DB_PATH" >&2; exit 1; }
# Resolve before changing directory; all paths reach Node via argv, never code.
DB_PATH="$(cd "$(dirname "$DB_PATH")" && pwd)/$(basename "$DB_PATH")"
mkdir -p "$BACKUP_DIR"
BACKUP_DIR="$(cd "$BACKUP_DIR" && pwd)"
TMP_DIR="$(mktemp -d "$BACKUP_DIR/.calendar-backup.XXXXXXXX")"
trap 'rm -rf -- "$TMP_DIR"' EXIT
SNAPSHOT="$TMP_DIR/snapshot.db"

if command -v sqlite3 >/dev/null 2>&1; then
  # A fixed relative output name avoids SQLite dot-command path quoting entirely.
  (cd "$TMP_DIR" && sqlite3 -readonly "$DB_PATH" '.timeout 10000' '.backup snapshot.db')
  [ "$(sqlite3 -readonly "$SNAPSHOT" 'PRAGMA integrity_check;')" = ok ]
else
  node "$(dirname "${BASH_SOURCE[0]}")/check-node.cjs" \
    || { echo "Node 需 22.13+ 或 24+ 才能无标记使用 node:sqlite" >&2; exit 1; }
  node - "$DB_PATH" "$SNAPSHOT" <<'NODE'
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
const [source, target] = process.argv.slice(2);
if (!fs.statSync(source).isFile() || fs.statSync(source).size === 0) throw new Error('Database missing or empty');
const db = new DatabaseSync(source, { readOnly: true });
try {
  db.exec('PRAGMA busy_timeout = 10000');
  db.prepare('VACUUM INTO ?').run(target);
} finally { db.close(); }
const copy = new DatabaseSync(target, { readOnly: true });
try {
  const rows = copy.prepare('PRAGMA integrity_check').all();
  if (rows.length !== 1 || Object.values(rows[0])[0] !== 'ok') throw new Error('Backup integrity check failed');
} finally { copy.close(); }
NODE
fi

gzip "$SNAPSHOT"
# Unique staging suffix prevents simultaneous invocations overwriting a backup.
FINAL="$BACKUP_DIR/calendar-${STAMP}-${TMP_DIR##*.}.db.gz"
mv -- "$SNAPSHOT.gz" "$FINAL"
find "$BACKUP_DIR" -maxdepth 1 -type f -name 'calendar-*.db.gz' -mtime "+${KEEP_DAYS}" -delete

echo "$(date '+%Y-%m-%d %H:%M:%S') 备份完成：$FINAL"
