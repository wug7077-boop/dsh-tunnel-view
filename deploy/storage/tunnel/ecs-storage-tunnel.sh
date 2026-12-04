#!/usr/bin/env bash
set -euo pipefail

# 管理开发机到阿里云 ECS 的加密 SSH 端口转发隧道（PostgreSQL + MinIO API + MinIO Console）。
# 用法：
#   bash deploy/storage/tunnel/ecs-storage-tunnel.sh start|stop|status|foreground [SSH_HOST]

ACTION="${1:-status}"
ECS_HOST="${2:-aliyun-jump}"
LOCAL_PG_PORT="${LOCAL_PG_PORT:-15432}"
LOCAL_MINIO_PORT="${LOCAL_MINIO_PORT:-19000}"
LOCAL_CONSOLE_PORT="${LOCAL_CONSOLE_PORT:-19001}"
REMOTE_PG_PORT="${REMOTE_PG_PORT:-55432}"
REMOTE_MINIO_PORT="${REMOTE_MINIO_PORT:-59000}"
REMOTE_CONSOLE_PORT="${REMOTE_CONSOLE_PORT:-59001}"
CTRL_SOCKET="${XDG_RUNTIME_DIR:-/tmp}/dsh-ecs-storage-${ECS_HOST}.sock"

ssh_args=(
  -C
  -o ExitOnForwardFailure=yes
  -o ServerAliveInterval=30
  -o ServerAliveCountMax=3
  -o TCPKeepAlive=yes
  -L "127.0.0.1:${LOCAL_PG_PORT}:127.0.0.1:${REMOTE_PG_PORT}"
  -L "127.0.0.1:${LOCAL_MINIO_PORT}:127.0.0.1:${REMOTE_MINIO_PORT}"
  -L "127.0.0.1:${LOCAL_CONSOLE_PORT}:127.0.0.1:${REMOTE_CONSOLE_PORT}"
)

case "${ACTION}" in
  start)
    if ssh -S "${CTRL_SOCKET}" -O check "${ECS_HOST}" 2>/dev/null; then
      echo "SSH 隧道已在运行（${ECS_HOST} -> 127.0.0.1:${LOCAL_PG_PORT}/${LOCAL_MINIO_PORT}/${LOCAL_CONSOLE_PORT}）。"
      exit 0
    fi
    rm -f "${CTRL_SOCKET}"
    ssh -fNT -M -S "${CTRL_SOCKET}" "${ssh_args[@]}" "${ECS_HOST}"
    echo "SSH 隧道已启动：PG=127.0.0.1:${LOCAL_PG_PORT}, MinIO=127.0.0.1:${LOCAL_MINIO_PORT}, Console=http://127.0.0.1:${LOCAL_CONSOLE_PORT}"
    ;;
  foreground)
    exec ssh -NT "${ssh_args[@]}" "${ECS_HOST}"
    ;;
  stop)
    if ssh -S "${CTRL_SOCKET}" -O exit "${ECS_HOST}" 2>/dev/null; then
      echo "SSH 隧道已停止。"
    else
      echo "未检测到运行中的 SSH 隧道。"
    fi
    rm -f "${CTRL_SOCKET}"
    ;;
  status)
    if ssh -S "${CTRL_SOCKET}" -O check "${ECS_HOST}" 2>/dev/null; then
      echo "RUNNING · ${ECS_HOST} -> PG=127.0.0.1:${LOCAL_PG_PORT}, MinIO=127.0.0.1:${LOCAL_MINIO_PORT}, Console=127.0.0.1:${LOCAL_CONSOLE_PORT}"
    else
      echo "STOPPED · 请执行: bash deploy/storage/tunnel/ecs-storage-tunnel.sh start ${ECS_HOST}"
      exit 1
    fi
    ;;
  *)
    echo "用法: $0 {start|stop|status|foreground} [SSH_HOST]" >&2
    exit 2
    ;;
esac
