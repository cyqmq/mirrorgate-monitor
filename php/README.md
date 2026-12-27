# MirrorGate PHP 只读数据站（分流 D1 / Worker 压力）

把 `monitor-station/php/` 整个目录上传到 PHP 主机的站点根目录（InfinityFree 的 `htdocs/`，或任意子目录），即可提供只读 API：

| 路径 | 内容 |
|---|---|
| `GET /api/baseline` | 各镜像最新基线（含 `trend` / `regions`），与监测站 `/api/baseline` 同结构 |
| `GET /api/history?hours=72&mirror=<id>` | 小时级历史（按快照过滤） |
| `GET /api/user-stats` | 众包聚合快照 |
| `GET /api/ingest-stats` | 匿名下载统计快照 |
| `GET /api/catalog` | Ed25519 签名的镜像清单（支持 `If-None-Match` → 304） |
| `GET /api/health` | `{ok, source:"php", snapshots:[...]}` |

所有响应带 CORS 与 `ETag` / `304`。**不需要在 PHP 主机上配置数据库**：数据来自 `data/*.json` 快照。

## 更新数据

在 `monitor-station/` 下：

```bash
# 拉取监测站快照 + 归档到 MySQL（同时写入 php/data/*.json）
node --env-file=.env tools/sync-to-mysql.mjs
```

把 `php/data/` 里更新后的 `*.json` 重新上传即可（或只上传变化的文件）。GitHub Actions 的 `archive.yml` 若配置了 `MYSQL_*` secrets 也会定时跑同一脚本。

## 接到 MirrorGate

- 路由 Worker：把 `MONITOR_API` 指向本 PHP 站点（如 `https://clc.xo.je`），`/api/baseline` 直接命中 PHP 快照，不经过监测站 Worker/D1。
- 控制台：在 `site/site-config.js` 里设置 `msBase` 为 PHP 站点地址（需带 `/api` 路径的端点与监测站同名）。
- Go 引擎：`catalogUrls` 可把 `https://clc.xo.je/api/catalog` 放在列表首位（与 GitHub Releases 双通道）。
- 监测站 Worker：配置 `OFFLOAD_API`（如 `https://clc.xo.je`）后，`/api/history`、`/api/user-stats`、`/api/ingest-stats` 会优先转发给 PHP，失败再回退 D1。
