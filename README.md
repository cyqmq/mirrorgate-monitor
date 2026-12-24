# MirrorGate 监测站

**附属仓库**：本仓库是 [`cyqmq/mirrorgate`](https://github.com/cyqmq/mirrorgate) 主仓库的**监测站附属仓库**
（独立 Worker + 独立 D1 + 独立子域 `ms.clc.ccwu.cc`），实时读 Cloudflare D1，MySQL 低频归档。

体系分治为「**引擎 / 主仓库（路由控制台）/ 本监测站 / 自动路由模块**」四个仓库：

| 仓库 | 角色 | 子域 |
| --- | --- | --- |
| [`cyqmq/mirrorgate-go`](https://github.com/cyqmq/mirrorgate-go)（引擎） | Go 引擎：`core/`（路由/评分/探测）+ CLI + `cmd/sitegen` + 网关 + C ABI + 移动绑定 + 权威 `core.js` | —（库/CLI，无子域） |
| [`cyqmq/mirrorgate`](https://github.com/cyqmq/mirrorgate)（主） | 路由控制台 + `go.` 短链 Worker + 数据管线（sitegen 来自引擎仓库） | `mirror.<域名>`、`go.<域名>` |
| **本仓库** `cyqmq/mirrorgate-monitor`（监测站） | Cron 探测 + D1 实时 + MySQL 归档 + 仪表盘 | `ms.<域名>` |
| [`cyqmq/mirrorgate-router`](https://github.com/cyqmq/mirrorgate-router) | 自动路由模块：动态路由 Worker（读实时监测基线选镜像） | `router.<域名>` |

> **域名原则**：所有镜像相关子域挂在**同一个主域名**（如 `clc.ccwu.cc`），其余域名不挂镜像子域。

## 架构

```
探测: Worker Cron 每 5 分钟(延迟) / 每小时(速度) 用固定样本实测全部镜像
  └─> Cloudflare D1 (probes 7 天原始 + probe_hourly 90 天聚合)   ← 实时读
  └─> Worker /api/summary /api/history /api/baseline /api/export  → Chart.js 前端
MySQL 归档: 本机 Node 脚本 tools/sync-to-mysql.mjs 拉 /api/export → 广州 MySQL 8.4(主)
            / 香港 5.7(备)，低频/手动或任务计划
```

- **免费边界**：Worker 免费版不能直连 MySQL（无 Hyperdrive）。实时读走 D1；
  MySQL 只做长期归档，由**你本机**（有 Node）跑同步脚本写入。
- **广州优先**：`tools/sync-to-mysql.mjs` 连广州 MySQL 8.4（LTS）；香港 5.7 已 EOL，
  仅作备份/第二目标。

## 目录

- `src/index.js` Worker：`/api/*` + `scheduled` 探测
- `src/probe.js` 服务端探测（fetch 延迟 + 可选 Range 256 KiB 速度）
- `src/lib/mirror-url.mjs` 自包含镜像 URL 构造（提取自 MirrorGate core.js）
- `src/db.js` D1 读写
- `src/mirrors.json` 监测清单（由 `scripts/sync-mirrors.mjs` 从 mirrorgate 生成）
- `public/` Chart.js 仪表盘
- `migrations/0001_init.sql` D1 表结构
- `tools/sync-to-mysql.mjs` D1 → MySQL 归档脚本
- `scripts/sync-mirrors.mjs` 同步 MirrorGate 镜像清单/探针 URL

## 本地跑

```bash
npm install
cp .dev.vars.example .dev.vars   # 填 EXPORT_TOKEN（本地 dev 需要，gitignored）
npm run sync          # 从 ../mirrorgate/site/data/mirrors.json 生成 src/mirrors.json
npm run db:init       # 本地 D1 建表
npm run dev           # wrangler dev --local
# 打开 http://localhost:8787 ，访问 /api/health
```

手动触发一轮探测（本地）：
```bash
curl -H "x-monitor-token: <EXPORT_TOKEN>" "http://localhost:8787/__probe"
```
> 本地没有 cron 调度器，`src/index.js` 里加了 `GET /__probe` 调试端点用于手动跑一轮（带 `x-monitor-token` 头）。

## 部署

- **已部署**：D1 `mirrorgate-monitor`（`873a4b5c-2cd4-4d8f-8423-5f0d2fb91bb5`，region WNAM）、
  自定义域名 `ms.clc.ccwu.cc`、两个 Cron（`*/5 * * * *` 延迟轮 + `15 * * * *` 速度轮）。
  线上入口：`https://ms.clc.ccwu.cc`（workers.dev 仅本机不可直连时用 `https://mirrorgate-monitor.3532334911.workers.dev`）。
- 生产 D1 表已建（`npx wrangler d1 execute mirrorgate-monitor --remote --file migrations/0001_init.sql`）。
- **Secret（不入库）**：`EXPORT_TOKEN` 是 Worker secret，不在 `wrangler.toml`。
  设置/更新：`npx wrangler secret put EXPORT_TOKEN`。
- **再部署**：`npm run deploy`，或 push 到 `main` 由 `.github/workflows/deploy.yml` 自动部署
  （需仓库 secrets：`CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_ACCOUNT_ID`）。

## 开源准备

- `wrangler.toml`、`src/`、`public/`、`tools/`、`scripts/`、`test/` 均可公开。
- 机密文件已 gitignore：`.dev.vars`（本地 dev token）、`.env`（MySQL 连接串）。
  公开前确保 `.env` / `.dev.vars` 未入库，且 `EXPORT_TOKEN` 只存在于 Cloudflare secret。

## 手动触发探测

线上 `/__probe` 已用 `EXPORT_TOKEN` 保护（公网可被滥用），带 `x-monitor-token` 头调用：

```bash
curl -H "x-monitor-token: <EXPORT_TOKEN>" "https://ms.clc.ccwu.cc/__probe?speed=0"
# 本地（dev 服务起来后）同样要带该头
```

## MySQL 归档（GitHub Actions，上云定时）

归档在 **GitHub Actions 的云 runner** 上跑，不依赖你的本机（本机只保留 `.env` 供手动兜底）。
`npm run archive` = `node tools/sync-to-mysql.mjs`，同步两块到广州 MySQL 8.4：

1. **镜像元数据** → `mirrorgate_monitor_mirrors`：
   - 域名(`host/hostname`)、使用方式(`style`/`kinds`)、部署位置(`deployment`，在 `data/mirrors-meta.json` 填，Cloudflare 镜像留空)。
   - **云**：`cloud`(部署平台，取目录 `network`，空则由实测推断 `cloudflare`) + `cloudflare_fronted`(实测是否经 Cloudflare 前置，全部 39 个均为 1)。
   - **探针侧地理/网络**：`probe_colo`(运行探测的 Cloudflare 边缘 colo，取自 `cf-ray`)。
   - **目标镜像 IP**：**不存完整 IP**；`asn`/`asn_org`/`asn_cc` 仅对**非 Cloudflare 前置**(源站直连可见)的镜像解析——当前全部 CF 前置，故为 null，代码就绪。
   - 最近性能(`status/latency/speed`)、最近响应头(`server`/`cf_ray`)。
2. **历史性能** → `mirrorgate_monitor_hourly`：每小时聚合（p50/p95/速度/可用数），持续累积。

```bash
# 手动（本机，需先 cp .env.example .env 填真实值）
node --env-file=.env tools/sync-to-mysql.mjs
```

**云端定时**：`.github/workflows/archive.yml` 每小时 :25 触发 `npm run archive`。
把下面 secrets 加到 GitHub 仓库（Settings → Secrets and variables → Actions）：

| Secret | 值 |
|---|---|
| `MONITOR_API` | `https://ms.clc.ccwu.cc` |
| `EXPORT_TOKEN` | 与 Worker secret 相同 |
| `MYSQL_HOST` | 广州 MySQL 地址 |
| `MYSQL_PORT` | 43240 |
| `MYSQL_USER` | `mirrorgate` |
| `MYSQL_PASSWORD` | 密码（含 `#` 无需转义，secrets 直接透传） |
| `MYSQL_DATABASE` | `mirrorgate` |
| `MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL` | `1`（可选） |

两张 MySQL 表由脚本自动创建（`CREATE TABLE IF NOT EXISTS`）。
注意：GitHub Actions 的定时任务在仓库超过 60 天无提交的**私有**仓库会被禁用；公开仓库不受影响。

## 部署 Secrets

`.github/workflows/deploy.yml` 需要（Settings → Secrets and variables → Actions）：

| Secret | 说明 |
|---|---|
| `CLOUDFLARE_API_TOKEN` | 账号级 API Token（Workers Scripts:Edit + D1:Edit） |
| `CLOUDFLARE_ACCOUNT_ID` | `e04a3494a44833cc95ad8b382b9c0eae`（绕过 wrangler 的 `/memberships` 调用） |

## 镜像元数据（`data/mirrors-meta.json`）

`sync-mirrors.mjs` 会把 `data/mirrors-meta.json` 合并进 `src/mirrors.json` 的 `meta` 字段，
Worker 的 `/api/mirrors` 暴露它，归档时写入 MySQL。每个镜像可填：

- `deployment`：物理/区域部署位置（如 `香港` / `东京` / `广州` / `北美`）。
- `note`：备注（如源站待确认）。

`network`（云厂商）由 MirrorGate 目录提供，无需重复填写；`server`/`cf_ray` 由探针实测自动补充。

## 联动 MirrorGate 基线

- `/api/baseline` 返回最新实测聚合（形状兼容 `mirrors.json` 的 baseline 条目）。
- `npm run baseline` 拉取并写入 `../mirrorgate/site/data/baseline.monitor.json`
  （map：`{ <镜像id>: { source:"monitor", checkedAt, status, latencyMs, speedBps, reliability } }`），
  供 mirrorgate 的 `sitegen` 合并进其 `mirrors.json`，替代/并列 Globalping 基线。

> 自托管部署（D1 / MySQL / Workers / GitHub Actions secrets / 域名绑定 / 基线联动）见本仓库
> [`SELF-HOSTING.md`](SELF-HOSTING.md)；主仓库 [`cyqmq/mirrorgate`](https://github.com/cyqmq/mirrorgate)
> 的 `SELF-HOSTING.md` 覆盖控制台、`go.` Worker 与 sitegen。
