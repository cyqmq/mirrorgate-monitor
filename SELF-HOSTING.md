# 自托管：MirrorGate 监测站（mirrorgate-monitor）

监测站是三个独立仓库之一，自带独立 Cloudflare Worker + D1 + 独立子域。
本文档面向自托管者，说明从零到上线的完整步骤。

## 三仓库布局

| 仓库 | 内容 | Cloudflare 资源 | 建议子域 |
|---|---|---|---|
| `mirrorgate`（主） | 路由控制台（静态） + `go.<domain>` 重定向 Worker + sitegen | `mirrorgate`（assets Worker）、`mirrorgate-go`（redirect） | `mirror.<主域名>` |
| `mirrorgate-monitor`（本仓库） | 监测 Worker（Cron 探测 + D1 + API + 仪表盘） | `mirrorgate-monitor`、D1 `mirrorgate-monitor` | `ms.<主域名>` |
| `mirrorgate-router`（计划） | 自动路由模块（读监测数据决策） | 待定 | `router.<主域名>` |

> 原则：所有子域挂**同一个主域名**（如 `clc.ccwu.cc`）；其他域名不挂镜像相关子域。

## 前置

- Node.js ≥ 20（本地 + GitHub Actions）
- Cloudflare 账号 + **账号级 API Token**（`Workers Scripts:Edit` + `D1:Edit`）
- GitHub 仓库（公开，跑 deploy/archive/test workflows）
- （可选）MySQL 8.x（长期归档；D1 可独立运行）
- mirrorgate 仓库副本（仅当需要 `npm run sync` 重新同步镜像清单）

## 目录

- `src/index.js` Worker：`/api/summary` `/api/history` `/api/baseline` `/api/mirrors` `/api/export` + `scheduled` 探测
- `src/probe.js` 探测（fetch 延迟 + 可选 Range 256 KiB 速度 + 抓 `server`/`cf-ray`）
- `src/lib/mirror-url.mjs` 镜像 URL 构造（url/host/template）
- `src/db.js` D1 读写（schema 内联，幂等建列）
- `src/mirrors.json` 监测清单（`scripts/sync-mirrors.mjs` 生成）
- `data/mirrors-meta.json` 部署位置等人工元数据
- `migrations/0001_init.sql` D1 表结构
- `public/` Chart.js 仪表盘
- `tools/sync-to-mysql.mjs` D1 → MySQL 归档
- `scripts/pull-baseline.mjs` 拉 `/api/baseline` 喂 mirrorgate sitegen
- `.github/workflows/` deploy / archive / test

## 部署步骤

### 1. 安装与清单
```bash
npm ci
npm run sync        # 从 ../mirrorgate/site/data/mirrors.json 生成 src/mirrors.json
npm test            # 13 项单测
```

### 2. 建 D1 + 绑定
```bash
npx wrangler d1 create mirrorgate-monitor   # 把返回的 database_id 填入 wrangler.toml
npx wrangler d1 execute mirrorgate-monitor --remote --file migrations/0001_init.sql
```

### 3. Secret（不入库）
```bash
npx wrangler secret put EXPORT_TOKEN        # 长随机串，保护 /api/export/commit 与 /__probe
```
`wrangler.toml` 不放任何 secret；本地开发用 `.dev.vars`（gitignored）。

### 4. 部署 + 绑定子域
```bash
# 账号级 token 无法调 /memberships，必须显式给账号 ID
export CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=<account_id>
npx wrangler deploy
# 在 wrangler.toml 的 [[routes]] 加 pattern="ms.<主域名>" custom_domain=true 后重新 deploy
```
线上入口：`https://ms.<主域名>`（Cron：`*/5 * * * *` 延迟轮 + `15 * * * *` 速度轮）。

### 5. MySQL 归档（可选）
```bash
cp .env.example .env   # 填 MONITOR_API / EXPORT_TOKEN / MYSQL_*
npm run archive        # = node tools/sync-to-mysql.mjs
```
- 需建库并授权：`CREATE DATABASE mirrorgate; GRANT ALL ON mirrorgate.* TO '<user>'@'%';`
- MySQL 8.x 无 TLS 需 `MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL=1`（默认）。
- 元数据策略：不存完整 IP；仅对非 Cloudflare 前置镜像追踪 ASN；Cloudflare 镜像不归档 geo/IP；探针侧 colo 归档到 `probe_colo`。

### 6. GitHub Actions secrets（10 个）
`CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_ACCOUNT_ID`、`MONITOR_API`、`EXPORT_TOKEN`、
`MYSQL_HOST`、`MYSQL_PORT`、`MYSQL_USER`、`MYSQL_PASSWORD`、`MYSQL_DATABASE`、`MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL`。
- `deploy.yml`：push 到 main → 幂等建表 + 部署。
- `archive.yml`：每小时 :25 云上归档。
- `test.yml`：push/PR → 语法检查 + 单测。

## 联动 mirrorgate 基线

monitor 的 `/api/baseline` 是权威基线。mirrorgate sitegen 有两种接法：
- 本地文件：monitor 仓库跑 `npm run baseline` 写入 `mirrorgate/site/data/baseline.monitor.json`，mirrorgate `sitegen -monitor-baseline ...`。
- 直连（推荐，解耦）：mirrorgate `sitegen -monitor-baseline-url https://ms.<主域名>/api/baseline`（公开端点）。

## 本地开发

```bash
cp .dev.vars.example .dev.vars   # 填 EXPORT_TOKEN
npm run db:init                  # 本地 D1 建表
npm run dev                      # wrangler dev --local
curl -H "x-monitor-token: <token>" "http://localhost:8787/__probe"
```

## 注意

- `wrangler.toml`、`site/data/mirrors.json` 等可公开；`.env`/`.dev.vars` 已 gitignore。
- 账号级 token 必须带 `CLOUDFLARE_ACCOUNT_ID`，否则 `wrangler deploy` 报 `/memberships` 9106。
