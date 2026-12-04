#!/usr/bin/env bash
set -euo pipefail

# 一键将 deploy/storage/ecs 编排文件发布到阿里云 ECS 并启动 PostgreSQL + MinIO。
# 用法：
#   bash deploy/storage/ecs/deploy-to-ecs.sh [SSH_HOST] [REMOTE_DIR]
# 示例：
#   bash deploy/storage/ecs/deploy-to-ecs.sh aliyun-jump /opt/dsh-tunnel-view-storage

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STORAGE_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
ECS_HOST="${1:-aliyun-jump}"
ECS_DIR="${2:-/opt/dsh-tunnel-view-storage}"
WRITE_LOCAL_CONFIG="${WRITE_LOCAL_CONFIG:-$HOME/dsh-tunnel-view-data/storage/storage-config.ecs.json}"
LOCAL_TUNNEL_PG_PORT="${LOCAL_TUNNEL_PG_PORT:-15432}"
LOCAL_TUNNEL_MINIO_PORT="${LOCAL_TUNNEL_MINIO_PORT:-19000}"

# 复用单条 SSH ControlMaster 连接，避免短时间多次握手触发服务端连接限流
CTRL_SOCK="$(mktemp -u "${XDG_RUNTIME_DIR:-/tmp}/dsh-ecs-deploy-XXXXXX.sock")"
TMP_ENV=""
cleanup() {
  ssh -S "${CTRL_SOCK}" -O exit "${ECS_HOST}" >/dev/null 2>&1 || true
  rm -f "${CTRL_SOCK}" ${TMP_ENV:+"${TMP_ENV}"}
}
trap cleanup EXIT

ssh -fNM -S "${CTRL_SOCK}" -o ControlPersist=120 -o ServerAliveInterval=15 "${ECS_HOST}"
rssh() { ssh -S "${CTRL_SOCK}" "${ECS_HOST}" "$@"; }
rscp() { scp -q -o "ControlPath=${CTRL_SOCK}" "$@"; }

echo "==> 同步编排与初始化脚本到 ${ECS_HOST}:${ECS_DIR}"
rssh "mkdir -p '${ECS_DIR}/backups' && chmod 700 '${ECS_DIR}' '${ECS_DIR}/backups'"
rscp \
  "${SCRIPT_DIR}/docker-compose.yml" \
  "${SCRIPT_DIR}/backup.sh" \
  "${STORAGE_ROOT}/shared/01-init-roles.sh" \
  "${ECS_HOST}:${ECS_DIR}/"
rssh "chmod 755 '${ECS_DIR}/01-init-roles.sh' '${ECS_DIR}/backup.sh'"

echo "==> 初始化 ECS .env（若已存在则保留原凭据）"
rssh bash -s -- "${ECS_DIR}" <<'REMOTE_ENV'
set -euo pipefail
ECS_DIR="$1"
ENV_FILE="${ECS_DIR}/.env"
if [[ ! -f "${ENV_FILE}" ]]; then
  PG_OWNER_PASS="$(openssl rand -hex 20)"
  PG_RUNTIME_PASS="$(openssl rand -hex 20)"
  MINIO_USER="dtv_ecs_$(openssl rand -hex 4)"
  MINIO_PASS="$(openssl rand -hex 20)"
  umask 077
  cat > "${ENV_FILE}" <<EOF
POSTGRES_IMAGE=postgres:16-alpine
MINIO_IMAGE=minio/minio:latest

POSTGRES_CONTAINER_NAME=dsh-tunnel-view-ecs-postgres
MINIO_CONTAINER_NAME=dsh-tunnel-view-ecs-minio
POSTGRES_MEM_LIMIT=512m
MINIO_MEM_LIMIT=512m

POSTGRES_PORT=55432
MINIO_API_PORT=59000
MINIO_CONSOLE_PORT=59001

POSTGRES_DB=dsh_tunnel_view
POSTGRES_USER=dtv_owner
POSTGRES_PASSWORD=${PG_OWNER_PASS}
POSTGRES_RUNTIME_USER=dtv_runtime
POSTGRES_RUNTIME_PASSWORD=${PG_RUNTIME_PASS}

MINIO_ROOT_USER=${MINIO_USER}
MINIO_ROOT_PASSWORD=${MINIO_PASS}
MINIO_BUCKET=tunnel-models
EOF
  chmod 600 "${ENV_FILE}"
  echo "已生成新的 ${ENV_FILE}（权限 600）"
else
  echo "复用已有 ${ENV_FILE}"
fi
REMOTE_ENV

echo "==> 检查并确保 ECS 所需镜像就绪"
ensure_ecs_image() {
  local target_img="$1"
  local fallback_mirror="${2:-}"
  if rssh "docker image inspect '${target_img}' >/dev/null 2>&1"; then
    echo "  [已存在] ${target_img}"
    return 0
  fi
  if [[ -n "${fallback_mirror}" ]] && rssh "docker pull '${fallback_mirror}' && docker tag '${fallback_mirror}' '${target_img}'" >/dev/null 2>&1; then
    echo "  [镜像源拉取成功] ${fallback_mirror} -> ${target_img}"
    return 0
  fi
  if rssh "docker pull '${target_img}'" >/dev/null 2>&1; then
    echo "  [直连拉取成功] ${target_img}"
    return 0
  fi
  echo "无法在 ECS 获取镜像 ${target_img}，请手动检查 ECS 镜像源或先在 ECS 拉取该镜像。" >&2
  exit 1
}

ensure_ecs_image "postgres:16-alpine" "docker.m.daocloud.io/library/postgres:16-alpine"
ensure_ecs_image "minio/minio:latest" ""

echo "==> 启动 ECS PostgreSQL + MinIO 容器并等待健康检查"
rssh "cd '${ECS_DIR}' && docker compose up -d --wait && docker compose ps"

echo "==> 安装 ECS 每日 03:30 备份定时任务（幂等）"
rssh bash -s -- "${ECS_DIR}" <<'REMOTE_CRON'
set -euo pipefail
ECS_DIR="$1"
CRON_LINE="30 3 * * * BASE_DIR=${ECS_DIR} ${ECS_DIR}/backup.sh >> ${ECS_DIR}/backups/backup.log 2>&1"
EXISTING="$(crontab -l 2>/dev/null || true)"
if ! grep -Fq "${ECS_DIR}/backup.sh" <<< "${EXISTING}"; then
  { printf '%s\n' "${EXISTING}"; printf '%s\n' "${CRON_LINE}"; } | sed '/^$/d' | crontab -
  echo "已添加每日 03:30 备份 cron"
else
  echo "备份 cron 已存在"
fi
REMOTE_CRON

if [[ -n "${WRITE_LOCAL_CONFIG}" && "${WRITE_LOCAL_CONFIG}" != "none" ]]; then
  echo "==> 生成本机 ECS 存储配置（经 SSH 隧道 127.0.0.1:${LOCAL_TUNNEL_PG_PORT} / ${LOCAL_TUNNEL_MINIO_PORT}）：${WRITE_LOCAL_CONFIG}"
  mkdir -p "$(dirname "${WRITE_LOCAL_CONFIG}")"
  TMP_ENV="$(mktemp)"
  chmod 600 "${TMP_ENV}"
  rscp "${ECS_HOST}:${ECS_DIR}/.env" "${TMP_ENV}"
  TMP_ENV="${TMP_ENV}" \
    LOCAL_TUNNEL_PG_PORT="${LOCAL_TUNNEL_PG_PORT}" \
    LOCAL_TUNNEL_MINIO_PORT="${LOCAL_TUNNEL_MINIO_PORT}" \
    WRITE_LOCAL_CONFIG="${WRITE_LOCAL_CONFIG}" \
    node -e '
      const fs = require("fs");
      const env = Object.fromEntries(
        fs.readFileSync(process.env.TMP_ENV, "utf8").split(/\r?\n/)
          .filter(line => line && !line.startsWith("#") && line.includes("="))
          .map(line => { const i = line.indexOf("="); return [line.slice(0, i).trim(), line.slice(i + 1).trim()]; })
      );
      const out = {
        databaseUrl: `postgresql://${encodeURIComponent(env.POSTGRES_USER)}:${encodeURIComponent(env.POSTGRES_PASSWORD)}@127.0.0.1:${process.env.LOCAL_TUNNEL_PG_PORT}/${env.POSTGRES_DB}`,
        objectStore: {
          endPoint: "127.0.0.1",
          port: Number(process.env.LOCAL_TUNNEL_MINIO_PORT),
          useSSL: false,
          accessKey: env.MINIO_ROOT_USER,
          secretKey: env.MINIO_ROOT_PASSWORD,
          bucket: env.MINIO_BUCKET || "tunnel-models",
        },
      };
      fs.writeFileSync(process.env.WRITE_LOCAL_CONFIG, JSON.stringify(out, null, 2) + "\n", { mode: 0o600 });
    '
  chmod 600 "${WRITE_LOCAL_CONFIG}"
  echo "已写入 ${WRITE_LOCAL_CONFIG}（权限 600，凭据未打印到终端）"

  echo "==> 确保本机到 ECS 的 SSH 隧道已启动，并自动创建对象存储桶"
  bash "${STORAGE_ROOT}/tunnel/ecs-storage-tunnel.sh" start "${ECS_HOST}"
  CONFIG_PATH="${WRITE_LOCAL_CONFIG}" node --input-type=module -e '
    import { readFile } from "node:fs/promises";
    import { Client } from "minio";
    const cfg = JSON.parse(await readFile(process.env.CONFIG_PATH, "utf8"));
    const { bucket, ...opts } = cfg.objectStore;
    const client = new Client(opts);
    const exists = await client.bucketExists(bucket);
    if (!exists) {
      await client.makeBucket(bucket);
      console.log("已自动创建 ECS MinIO 桶:", bucket);
    } else {
      console.log("ECS MinIO 桶已存在:", bucket);
    }
  '
fi

echo "==> 部署完成。"
