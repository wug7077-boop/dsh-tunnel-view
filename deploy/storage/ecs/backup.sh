#!/usr/bin/env bash
set -euo pipefail

# 在阿里云 ECS 上执行的每日 PostgreSQL (tunnel_view) 备份脚本。
# 默认保留最近 14 天快照，路径：/opt/dsh-tunnel-view-storage/backups/

BASE_DIR="${BASE_DIR:-/opt/dsh-tunnel-view-storage}"
BACKUP_DIR="${BACKUP_DIR:-${BASE_DIR}/backups}"
RETENTION_DAYS="${RETENTION_DAYS:-14}"

if [[ ! -f "${BASE_DIR}/.env" ]]; then
  echo "缺少 ${BASE_DIR}/.env" >&2
  exit 1
fi

set -a
# shellcheck disable=SC1091
source "${BASE_DIR}/.env"
set +a

CONTAINER="${POSTGRES_CONTAINER_NAME:-dsh-tunnel-view-ecs-postgres}"
STAMP="$(date +%Y%m%d-%H%M%S)"
TARGET="${BACKUP_DIR}/tunnel_view-${STAMP}.dump"

mkdir -p "${BACKUP_DIR}"
chmod 700 "${BACKUP_DIR}"

docker exec "${CONTAINER}" pg_dump -Fc --schema=tunnel_view -U "${POSTGRES_USER:-dtv_owner}" -d "${POSTGRES_DB:-dsh_tunnel_view}" > "${TARGET}.tmp"
mv "${TARGET}.tmp" "${TARGET}"
chmod 600 "${TARGET}"

find "${BACKUP_DIR}" -type f -name 'tunnel_view-*.dump' -mtime "+${RETENTION_DAYS}" -delete
echo "Backup OK: ${TARGET} ($(du -h "${TARGET}" | awk '{print $1}'))"
