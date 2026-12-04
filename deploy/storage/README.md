# 双端数据库与对象库部署归档（Local + Aliyun ECS）

本目录存档 `dsh-tunnel-view` 双机开发所需的 PostgreSQL 16 + MinIO 编排、阿里云 ECS 远端部署脚本、SSH 加密隧道及脱敏配置模板，配合 `dsh-tunnel-view/storage-profiles` 插件实现一键校验、切库、对账与本地↔远程双向同步。

> **安全约定**：真实 `.env` 与 `storage-config.*.json` 均在仓库外（或已被 `.gitignore` 忽略），本目录只存档不含明文密码的编排、脚本与 `.example` 模板。

## 目录归类

| 路径 | 用途 |
| --- | --- |
| `shared/01-init-roles.sh` | PostgreSQL 首次建库脚本：创建 `dtv_runtime` 角色、建立 `tunnel_view` schema 并授予默认表/序列权限。 |
| `shared/storage-config.example.json` | 仓库外 `storage-config.*.json` 结构模板（供 `storage-profiles` 插件引用）。 |
| `shared/storage-profiles.example.json` | 数据源管理插件 `${DSH_HOME}/storage-profiles.json` 示例。 |
| `local/docker-compose.yml`、`local/.env.example` | 本地开发机（电脑 A / 电脑 B 通用）PostgreSQL 16 + MinIO 编排（监听 `127.0.0.1:55432 / 59000 / 59001`，自动建桶 `tunnel-models`）。 |
| `ecs/docker-compose.yml`、`ecs/.env.example` | 阿里云 ECS 专用的 PostgreSQL 16 + MinIO 编排（面向 2G 内存 ECS 限额与参数调优，仅监听 ECS `127.0.0.1`，不暴露公网端口）。 |
| `ecs/backup.sh` | ECS 每日自动备份脚本（`pg_dump -Fc --schema=tunnel_view`，保留最近 14 天）。 |
| `ecs/deploy-to-ecs.sh` | 一键发布到 ECS `/opt/dsh-tunnel-view-storage/`、自动生成强随机 `.env`、启动服务、安装每日备份 cron，并在本机生成 `storage-config.ecs.json`。 |
| `tunnel/ecs-storage-tunnel.sh` | 手动 `start / stop / status` 管理到 ECS 的加密 SSH 端口转发（本机 `15432 → ECS 55432`，`19000 → 59000`，`19001 → 59001`）。 |
| `tunnel/ecs-storage-tunnel.service` | `systemd --user` 常驻自重连隧道单元（开机/断网自动重连）。 |

## 端口规划（零冲突、零公网暴露）

| 环境 | PostgreSQL | MinIO API | MinIO Console | 访问方式 |
| --- | --- | --- | --- | --- |
| 本地调试库（电脑 A / B） | `127.0.0.1:55432` | `127.0.0.1:59000` | `127.0.0.1:59001` | 本机直连 Docker 回环 |
| 阿里云 ECS 远程库（ECS 本机） | `127.0.0.1:55432` | `127.0.0.1:59000` | `127.0.0.1:59001` | 仅 ECS 内部回环，安全组无需放行 |
| 阿里云 ECS 远程库（开发机访问） | `127.0.0.1:15432` | `127.0.0.1:19000` | `127.0.0.1:19001` | 经 `aliyun-jump` SSH 加密隧道转发 |

## 首次部署到阿里云 ECS

```bash
# 1. 发布编排、自动生成 ECS 凭据、启动 PG + MinIO，并写入本机 ~/dsh-tunnel-view-data/storage/storage-config.ecs.json
bash deploy/storage/ecs/deploy-to-ecs.sh aliyun-jump /opt/dsh-tunnel-view-storage

# 2. 启动加密 SSH 隧道（或在 Linux 桌面安装为 systemd --user 常驻服务）
bash deploy/storage/tunnel/ecs-storage-tunnel.sh start aliyun-jump
```

## 第二台开发电脑快速接入

```bash
# 1. 启动本机调试库（PostgreSQL 55432 + MinIO 59000）
cp deploy/storage/local/.env.example deploy/storage/local/.env
# 编辑 deploy/storage/local/.env 替换默认密码后启动：
docker compose -f deploy/storage/local/docker-compose.yml up -d

# 2. 参照 deploy/storage/shared/storage-config.example.json 在仓库外生成本机配置（chmod 600）：
#    ~/dsh-tunnel-view-data/storage/storage-config.local.json   (指向 127.0.0.1:55432 / 59000)
#    ~/dsh-tunnel-view-data/storage/storage-config.ecs.json     (可运行 deploy-to-ecs.sh 复用 ECS 凭据自动生成)

# 3. 启动到 ECS 的 SSH 隧道
bash deploy/storage/tunnel/ecs-storage-tunnel.sh start aliyun-jump

# 4. 打开 DSH 工作台「系统管理 → 插件管理 → 数据源管理 → 配置」
#    登记 local-pg 与 ecs-remote 后，一键执行「远程 → 本地（拉取同步）」或「本地 → 远程（上传同步）」
```

## 安装本机常驻 SSH 隧道（Linux systemd --user）

```bash
mkdir -p ~/.config/systemd/user
cp deploy/storage/tunnel/ecs-storage-tunnel.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now ecs-storage-tunnel.service
systemctl --user status ecs-storage-tunnel.service
```
