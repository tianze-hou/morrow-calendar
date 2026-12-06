# 服务器部署指南

从环境依赖到构建、运行、配置、备份和排障的完整说明。

多用户与鉴权（口令登录 + API 令牌）已实现且默认开启，配置方法见第 5 节。
只有当服务跑在本机、不对外时，才建议用 `AUTH_ENABLED=false` 把它关掉。

## 1. 环境依赖

| 依赖 | 版本要求 | 说明 |
| --- | --- | --- |
| Node.js | 22.13+ 或 24+ | 支持范围 `^22.13.0 \|\| >=24.0.0`；用到无标记 `node:sqlite` 备份回退路径。由 `deploy/check-node.cjs` 统一检查 |
| npm | ≥ 10 | 随 Node 一起装 |
| SQLite 驱动 | 二选一 | 默认优先 `better-sqlite3`（原生，Node 22 有预编译包，通常无需工具链）；装不上会打印中文警告并自动回退 `node-sqlite3-wasm`（纯 WASM，零编译） |
| curl | 任意 | 部署脚本用它做健康检查 |
| rsync | 任意 | 部署脚本用它同步产物 |
| git | 任意 | 用 `deploy/update.sh` 在服务器上就地升级时需要（拉取目标版本、记录回滚点） |
| systemd 或 pm2 | 二选一 | 进程守护，脚本默认走 systemd |
| Caddy（可选） | 2.x | 反向代理 + 自动 HTTPS |

关于驱动的选择：留空 `DB_DRIVER` 即自动（原生优先、WASM 兜底），这是推荐配置。两者写入路径都走同一份 SQL 与事务，业务代码不用改。

想要确定性（比如容器里只想装一个），明确写 `DB_DRIVER=better-sqlite3`：此时装不上会直接启动失败，不会静默降级，免得线上"以为在用原生、其实在跑 WASM"。写 `DB_DRIVER=wasm` 则完全跳过原生加载。

WASM 驱动使用 `journal_mode = DELETE` 而不是 WAL，因为 WAL 在该 VFS 实现下会间歇抛 `disk I/O error`。所以升级或迁移时若发现 `calendar.db-journal`、`calendar.db.lock` 残留文件，直接删掉即可，它们是异常退出留下的陈旧回滚日志。

## 2. 目录约定

| 路径 | 用途 | 备注 |
| --- | --- | --- |
| `/opt/morrow-calendar` | 应用目录（`dist/`、`dist-server/`、`node_modules/`） | 每次部署整体覆盖 |
| `/var/lib/morrow-calendar` | 数据目录（`calendar.db`） | 必须在代码目录之外，否则部署会被覆盖 |
| `/etc/morrow-calendar.env` | 环境变量文件 | 权限 0600 |
| `/var/backups/morrow-calendar` | 数据库备份 | 建议另机异地保存 |

## 3. 构建

```bash
# 在开发机上，或直接在服务器上
npm ci                 # 严格按 lockfile 安装（含 devDependencies，构建需要）
npm run build          # = 前端 vite build + 后端 esbuild 打包
```

> 服务器可以自己构建，不必依赖开发机打包上传。早前 `deploy.sh` 之所以弃用，是因为三个坑，现已全部修掉：
> ① 它先 `npm ci --omit=dev` 再 build，而构建需要 vite/tsc/esbuild，必然失败——现在改成「全量装（`--include=dev`）→ 构建 → `npm prune --omit=dev`」；
> ② `@rollup/rollup-win32-x64-msvc` 是 Windows 专用二进制，留在 `devDependencies` 里会让 Linux 上的 `npm ci` 直接 `EBADPLATFORM`——已挪到 `optionalDependencies`（带 `os: ["win32"]`，Linux 自动跳过、Windows 照常装）；
> ③ lockfile 是在 Windows 上生成的，只记了 Windows 的平台二进制，缺 `@rollup/rollup-linux-x64-gnu`、`lightningcss-linux-x64-gnu` 等，Linux 上 `npm ci` 装完会在构建时找不到原生模块——已把全部平台的二进制条目补进 lock（纯追加，未改任何依赖版本）。
>
> 低配机器（如 1.9G 内存）构建若因内存不足失败，先加一块 swap 再重试；`vite build` 这类前端构建最吃内存。

产物：

| 产物 | 内容 |
| --- | --- |
| `dist/` | 前端静态资源（HTML + CSS + JS，已按 react / calendar 分包） |
| `dist-server/index.mjs` | 后端单文件产物（约 47 KB，`--packages=external`，运行时依赖 `node_modules`） |

后端同时托管前端静态资源：只要 `dist/` 存在，访问根路径就是完整页面，不需要额外配 nginx 静态目录。

只构建其中一侧：

```bash
npm run build:web      # 只出 dist/
npm run build:server   # 只出 dist-server/
```

## 4. 运行

### 4.1 一键部署（推荐，systemd）

```bash
sudo bash deploy/deploy.sh
```

脚本按顺序完成：环境检查（Node 22.13+ 或 24+）→ 安装完整构建依赖并 `npm run build` → 同步产物与运行时依赖到 `/opt/morrow-calendar` 并仅在安装目录剪除开发依赖 → 创建 `morrow` 系统用户 → 保留或生成 `/etc/morrow-calendar.env` → 安装并启动 systemd 服务 → 健康检查。可重复执行。源码构建目录保留开发依赖供后续复用。

常用运维命令：

```bash
systemctl status morrow-calendar
journalctl -u morrow-calendar -f
systemctl restart morrow-calendar
```

### 4.2 手动运行（调试用）

```bash
PORT=8787 DB_PATH=/var/lib/morrow-calendar/calendar.db node dist-server/index.mjs
```

### 4.3 pm2（不用 systemd 时）

```bash
npm i -g pm2
pm2 start deploy/ecosystem.config.cjs
pm2 save && pm2 startup     # 开机自启
pm2 logs morrow-calendar
```

注意：SQLite 是单文件写入，不能开 cluster 多实例。配置里 `instances: 1 / exec_mode: fork` 不要改。

## 5. 配置项

全部走环境变量（见 `deploy/morrow-calendar.env.example`）：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `8787` | 监听端口 |
| `DB_PATH` | `./data/calendar.db` | 数据库绝对路径，生产务必指向 `/var/lib/morrow-calendar/calendar.db` |
| `TZ_NAME` | `Asia/Shanghai` | 服务端默认时区，影响不带偏移的时间串解析 |
| `DB_DRIVER` | 自动（原生优先，回退 WASM） | `wasm` / `better-sqlite3` |
| `MAX_BATCH_SIZE` | `50` | 批量接口单次上限 |
| `AUTH_ENABLED` | `true` | 是否强制鉴权。`false` 时免登录，所有请求算作本地用户 |
| `ADMIN_USERNAME` | `admin` | 初始化引导预填的管理员用户名（自动建号时也用它） |
| `ADMIN_PASSWORD` | 空 | 留空则不在服务端建号，改由浏览器初始化引导创建首个管理员；设了则自动建号（口令不再随机生成、也不打印）。无浏览器环境务必设上 |
| `SESSION_DAYS` | `30` | 会话有效期（天） |
| `SESSION_COOKIE` | `morrow_session` | 会话 cookie 名 |
| `COOKIE_SECURE` | `NODE_ENV=production` 时为 `true` | 走 HTTPS 时保持 `true`；HTTP 直连必须置 `false`，否则浏览器不回传 cookie |
| `MAX_CALENDARS` | `20` | 每用户日历分组上限 |
| `MAX_TOKENS` | `10` | 每用户有效 API 令牌上限 |
| `CORS_ORIGINS` | 空 | 逗号分隔的跨域白名单。留空即不启用跨域（前端同源部署时不需要） |
| `NODE_ENV` | — | 设为 `production` |

### 5.1 首次启动：管理员与历史数据

首次启动（库里没有 `users` 行）时走哪条路，取决于有没有给初始口令：

| 情况 | 行为 |
| --- | --- |
| 多用户模式（默认）且**没有**设 `ADMIN_PASSWORD` | 服务端不建号，前端显示「初始化」向导，由人在浏览器里创建首个管理员。`GET /api/setup/status` 返回 `needsSetup: true`，启动横幅会打印一行提示。够不到浏览器的环境请改用下一行。 |
| 多用户模式且**设了** `ADMIN_PASSWORD` | 自动建号并把口令打进启动横幅。容器、CI、纯 SSH 部署建议走这条。 |
| `AUTH_ENABLED=false`（本机单人） | 自动建号，仍然打印口令；免登录模式下还有一个隐式的 `local` 账号兜底。 |

无论哪条路径，建号时都会顺带做三件事：

1. 为管理员建 `id='default'` 的默认日历分组；
2. 接管历史数据：把 v2 时代 `user_id IS NULL` 的日程与无归属的设置划归管理员；
3. 建好之后 `POST /api/setup/admin` 立刻封口（再调用返回 `409 ALREADY_EXISTS`），不会变成开账号的后门。

走自动建号时，启动横幅长这样：

```
  存储      better-sqlite3（better-sqlite3）→ /var/lib/morrow-calendar/calendar.db
  鉴权      已开启
  ── 首次启动，已创建管理员账号 ──
  用户名    admin
  口令      xxxxxxxxxxxxxxxx
  注意：这是口令唯一一次明文显示，请立即保存并尽快修改。
```

口令只打印这一次。忘了就跑 `npm run passwd -- --user admin` 重置（会同时踢掉该用户全部会话）。管理员也可以在网页「设置 → 用户」里重置他人口令。

### 5.2 运维脚本

```bash
npm run passwd -- --user admin              # 重置某用户口令（交互式输入新口令）
npm run token -- --user admin --name "Agent" # 为该用户签发 API 令牌，明文只显示一次
npm run seed                                 # 灌演示数据（会自动建「工作/学习/生活」分组）
```

### 5.3 给 AI Agent 发令牌

多用户下 Agent 不再用登录口令，改用令牌：

1. 管理员执行 `npm run token -- --user admin --name "Agent"`，或在前端「设置 → API 令牌」里创建；
2. 把明文令牌交给 Agent，请求头带 `Authorization: Bearer <令牌>`（也支持 `X-API-Token`）；
3. 令牌可随时吊销，且不影响当前登录状态。

### 5.4 反向代理（Caddy）

见 `deploy/Caddyfile.example`。因为后端已托管静态资源，整站反代到 `127.0.0.1:8787` 即可。

```caddyfile
schedule.example.com {
	encode gzip
	reverse_proxy 127.0.0.1:8787
}
```

```bash
caddy fmt --overwrite /etc/caddy/Caddyfile && systemctl reload caddy
```

关于 Caddy 前置认证：现在应用自己就有登录与令牌，不需要再叠一层 `basic_auth`。如果仍要加，注意 `basic_auth` 会连 `/api` 一起拦，AI Agent 将调不动接口，届时应把 `/api*` 单独放行。更简单的做法是直接用应用自己的 `AUTH_ENABLED=true` 加令牌。

### 5.5 MCP 端点的反代要点（必读）

MCP 端点是 `POST /api/mcp`，响应默认走 SSE（`text/event-stream`）。它和普通的 JSON 接口有一个关键差别：

> **反代不能对它做响应缓冲，否则客户端会一直挂着不返回。**

上面的 `encode gzip` 就是缓冲的来源之一。gzip 要攒够一个块才输出，而 SSE 是「有数据就立刻推一段」，两者天生冲突。表现很典型：`curl` 直接连 8787 秒回，走反代就转圈超时。

Caddy 的正确写法是把这条路径单独摘出来、关掉 flush 缓冲：

```caddyfile
schedule.example.com {
	encode gzip

	# MCP：SSE 不能被缓冲，单独处理
	@mcp path /api/mcp
	handle @mcp {
		reverse_proxy 127.0.0.1:8787 {
			flush_interval -1
		}
	}

	handle {
		reverse_proxy 127.0.0.1:8787
	}
}
```

如果用 nginx，同样要为这个 location 关掉缓冲与 gzip：

```nginx
location /api/mcp {
    proxy_pass         http://127.0.0.1:8787;
    proxy_http_version 1.1;
    proxy_set_header   Host $host;
    proxy_set_header   Authorization $http_authorization;

    proxy_buffering    off;   # 关键：不要攒包
    gzip               off;   # 关键：SSE 不能压缩
    proxy_read_timeout 300s;
}
```

改完务必重载（`systemctl reload caddy` / `nginx -s reload`）并用下面的命令验证——**必须从域名而不是 127.0.0.1 访问，否则测不到反代这一层**：

```bash
# 未鉴权：应返回 JSON-RPC 格式的 401（不是 REST 的信封）
curl -i -X POST https://<你的域名>/api/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'

# 带令牌：应在 5 秒内返回一个 SSE 包，内含 17 个工具的清单
curl -s --max-time 15 -X POST https://<你的域名>/api/mcp \
  -H "Authorization: Bearer <令牌>" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | head -c 400
```

正常响应形如：

```
event: message
data: {"result":{"tools":[{"name":"list_events",...

```

如果第二条命令卡住超过 10 秒才出结果，或者干脆超时，就是反代在缓冲，回到上面检查 `flush_interval` / `proxy_buffering`。

## 6. 数据与备份

```bash
sudo bash deploy/backup.sh
```

- 用 SQLite 官方的 `.backup` / `VACUUM INTO`，服务运行中也能安全备份，不需要停机。
- 默认保留 30 天（`KEEP_DAYS` 可改）。
- 定时备份：`0 3 * * * /usr/bin/bash /opt/morrow-calendar/deploy/backup.sh >> /var/log/morrow-calendar/backup.log 2>&1`

恢复：

```bash
systemctl stop morrow-calendar
gunzip -c /var/backups/morrow-calendar/calendar-20261012-030000.db.gz > /var/lib/morrow-calendar/calendar.db
chown morrow:morrow /var/lib/morrow-calendar/calendar.db
systemctl start morrow-calendar
```

## 7. 升级与回滚

两条路，按服务器情况选：**装好的生产实例用 7.1**（不需要 git，也不需要本地上传），服务器上有 git 工作副本且能直连 github.com 时用 7.2。

### 7.1 在服务器上直接更新（生产实例推荐）

```bash
sudo morrow-update                  # 升到 GitHub 默认分支的最新版本
sudo morrow-update --check          # 只看有没有新版本，不装（会列出中间差了哪几个提交）
sudo morrow-update --status         # 当前版本 / 服务状态 / 健康检查 / 最近备份
sudo morrow-update --rollback       # 回到上一个装过的版本
sudo morrow-update v0.3.0           # 升到指定 tag / 分支 / commit
sudo morrow-update --force          # 版本没变也重装一遍
sudo morrow-update --no-backup      # 跳过升级前备份（不建议）
sudo morrow-update --no-cache       # 不复用构建缓存，强制重新装依赖
```

`morrow-update` 是 `deploy/update-from-github.sh` 的短命令入口（装在 `/usr/local/bin`）。这个短命令由脚本自己维护：每次成功运行都会重写一遍，指向注册目录里那份脚本——所以升级脚本本身不需要人工安装，也不会停留在旧路径。当然也可以直接跑脚本本身。

**为什么不用 `git pull`**：`github.com` 的 HTTPS 在不少网络里是不通的（`git clone` / `git ls-remote` 直接超时），但 `api.github.com` 和 `codeload.github.com` 通常通。所以脚本改成两步走——用 API 把分支名 / tag / commit 解析成确切的 commit sha，再从 codeload 下载该 sha 的源码包，然后交给 `deploy/deploy.sh` 走原有流程。仓库公开时全程免鉴权，**服务器上不需要放任何密钥**。

脚本按顺序做这些事：

1. 体检：root 权限、Node 版本、curl / tar / rsync、数据库不在代码目录内
2. 取互斥锁 `/var/lock/morrow-update.lock`，防止两个更新同时写代码目录
3. 解析远端版本，与 `$APP_DIR/.deploy-version` 里记录的本机版本比对，相同就直接退出
4. 备份数据库（`deploy/backup.sh`，服务运行中也能安全备份）
5. 下载源码包并校验（空包或 tar 解不开会中止）
6. 源码同步到固定构建目录 `/var/cache/morrow-calendar/work`；`package-lock.json` 与 Node 版本都没变时，复用那里的 `node_modules`，跳过 `npm ci` 与依赖拷贝
7. 把当前代码存为回滚点 `$PREV_DIR`（默认 `/opt/morrow-calendar.prev`，只存源码，不含 `node_modules`）
8. 构建 → 安装 → 重启 → 健康检查
9. 记录新版本到 `.deploy-version`，并刷新 `/usr/local/bin/morrow-update`

第 5 步之后任一步失败，会自动用回滚点重新部署一次；回滚也失败时会明确告诉你服务可能处于停止状态、该查什么日志。数据目录全程不碰。

构建目录为什么是固定的：`node_modules` 有 280MB，`npm ci` 装一遍约 13 秒，来回拷两次反而更慢。所以构建不再在临时目录里做，而是固定在一个工作目录里——源码每次整体覆盖，依赖留在原地。依赖真有变化（`package-lock.json` 变了）或 Node 大版本变了，标记失效，自动回到完整安装并把新依赖同步到安装目录。

想固定线上版本就在本地打 tag（`git tag v0.3.0 && git push --tags`），服务器上 `sudo morrow-update v0.3.0`；回退就再执行一次旧 tag。

### 7.2 从 git 工作副本更新（服务器上有仓库副本时）

一次性做完「备份 → 拉版本 → 构建 → 重启 → 健康检查」，失败会自动切回上一个版本：

```bash
cd /path/to/source
sudo bash deploy/update.sh              # 升级到当前分支的远端最新
sudo bash deploy/update.sh v0.3.0       # 或指定 tag / 分支 / commit
sudo bash deploy/update.sh --no-pull    # 不拉代码，只按当前代码重新部署
```

脚本在动手前会先体检并拦住三类问题：Node 版本过低、工作副本有未提交改动、**数据库文件落在代码目录里**（后者会让 git 操作有覆盖数据的风险，必须先移到 `DATA_DIR`）。升级前的数据库备份落在 `/var/backups/morrow-calendar/calendar-preupdate-<时间戳>.db.gz`。

手动分步做也可以（`update.sh` 只是把下面这几步串起来）：

```bash
cd /path/to/source && git pull
sudo bash deploy/backup.sh          # 先备份
sudo bash deploy/deploy.sh          # 重建产物并 restart

# 回滚：切回上一个提交重新执行部署即可（数据目录独立，不受影响）
git checkout <上一个版本> && sudo bash deploy/deploy.sh
```

数据库 schema 变更由 `user_version` 迁移机制自动处理。当前版本是 3：新增 `users` / `sessions` / `api_tokens` / `calendars` 四张表，`events` 补了 `user_id`、`deleted_at` 列与索引。旧库升级无需手工干预，升级到 v3 后第一次启动会自动创建管理员并接管历史数据。升级前建议先跑一次 `deploy/backup.sh`。

> 三处环境怎么对齐：代码只有一份真相源（GitHub），本地写、推远端、服务器拉取，三处都不手改线上文件。数据（`calendar.db`）不进 git、也不进服务器上的代码目录，因此「同步代码」永远不会碰数据。想让线上固定某个版本，就在本地 `git tag v0.3.0 && git push --tags`，服务器上 `sudo morrow-update v0.3.0` 即可；要回退就再执行一次旧 tag。

## 8. 健康检查与验收

```bash
curl -fsS http://127.0.0.1:8787/api/health      # 应返回 status: ok、driver、eventCount、trashCount、userCount、authRequired、setupRequired
curl -fsS http://127.0.0.1:8787/api/setup/status # 空库时 needsSetup: true，表示还没初始化
curl -fsS http://127.0.0.1:8787/api/meta        # 自描述，含 authentication、onboarding、quickstart 与全部端点（每个端点带 auth 标记）
curl -fsS http://127.0.0.1:8787/api/agent.md    # 面向 Agent 的一页式简报（Markdown）
curl -fsS http://127.0.0.1:8787/                # 前端页面
```

鉴权开启后，业务接口要先登录拿会话 cookie：

```bash
# 1) 登录，把会话 cookie 存到 jar
curl -s -c /tmp/jar.txt -X POST http://127.0.0.1:8787/api/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"username":"admin","password":"<口令>"}'

# 2) 带上 cookie 访问
curl -fsS -b /tmp/jar.txt 'http://127.0.0.1:8787/api/events?window=today'

# 或改用令牌（免登录）
curl -fsS -H "Authorization: Bearer <令牌>" 'http://127.0.0.1:8787/api/events?window=today'
```

上线后建议跑一遍本地冒烟，把服务地址指到服务器即可（冒烟脚本会自行处理登录与令牌）：

```bash
SCHEDULE_API_BASE=https://你的域名/api npm run smoke
```

## 9. 排障速查

| 现象 | 排查 |
| --- | --- |
| 启动报 `Cannot find module 'better-sqlite3'` | `DB_DRIVER` 留空即为自动（原生优先，取不到才回退 WASM）；装好编译工具链后 `npm rebuild better-sqlite3 --build-from-source` 可恢复原生 |
| 启动报 `unable to open database file` | 生产库是 WAL 模式，而驱动回退到了 WASM（WASM 的 VFS 不支持 WAL）。看 `/api/health` 的 `storage.driver` 是不是 `better-sqlite3`，不是就重新编译原生模块并把 `DB_DRIVER` 留空 |
| 服务反复重启，日志 `203/EXEC` 或 `Failed to locate executable /usr/bin/node` | node 不在 `/usr/bin`（常见于装在 `/usr/local/bin`）。`deploy.sh` 会按 `command -v node` 的实际路径改写 systemd 单元，改完 `systemctl daemon-reload && systemctl restart morrow-calendar` |
| `morrow-update` 报无法访问 `api.github.com` | 服务器到 GitHub 不通。分别试 `curl -sS https://api.github.com` 与 `curl -sSIL https://codeload.github.com/tianze-hou/morrow-calendar/tar.gz/main`；注意 `github.com` 主站不通不影响本脚本，它只依赖后两个域名 |
| 日志出现「未能加载 better-sqlite3，回退到 node-sqlite3-wasm」 | 属于预期兜底，不是错误；想确认真实驱动看启动横幅的「存储」行或 `/api/health` 的 `storage.driver` |
| WASM 驱动间歇报 `disk I/O error` | 删掉 `calendar.db-journal` / `calendar.db.lock` 残留后重启；根治方式是启用 `better-sqlite3` |
| 日志报 `Dynamic require of "path"` | 用了旧构建命令；确认 `build:server` 带 `--packages=external` |
| 页面 404 但 `/api` 正常 | `dist/` 不存在，先跑 `npm run build:web` |
| 所有接口都返回 401 `UNAUTHORIZED` | 鉴权已开但没带 cookie/令牌；或 `COOKIE_SECURE=true` 却在 HTTP 下访问（浏览器不回传 cookie） |
| 登录成功但刷新后掉线 | 同样是 `COOKIE_SECURE` 与访问协议不匹配，HTTP 场景置 `false` |
| 时间差 8 小时 | 检查 `TZ_NAME`，并确保接口时间串带偏移 |
| 数据库被锁 | 不要开多实例；确认只有一个进程持有 `DB_PATH` |
| 改了设置刷新后复原 | 检查 `DB_PATH` 指向的库文件是否可写（`morrow` 用户权限） |
| 第二个管理员无法降级 | 设计如此：最后一个管理员不可降级/删除（`LAST_ADMIN`） |

## 10. 能力状态

| 能力 | 状态 |
| --- | --- |
| 初始化引导（浏览器创建首个管理员） | 已启用；设了 `ADMIN_PASSWORD` 或 `AUTH_ENABLED=false` 时改为服务端自动建号 |
| 多用户 / 权限（管理员、普通成员） | 已启用，数据按用户隔离 |
| 鉴权（口令登录 + API 令牌） | 已启用，默认 `AUTH_ENABLED=true` |
| 回收站（软删除 / 恢复 / 清空） | 已启用 |
| 多日历分组（配色、显隐、改名、删除迁移） | 已启用 |
| 白日 / 黑夜两套配色 | 已启用 |
| 日历分组共享给他人 | 未实现，表结构已留扩展余地（见 `docs/roadmap.md` #12） |
| 重复日程（RRULE） | 字段预留且恒为空，见 `docs/roadmap.md` #1 |
| Caddy 前置登录 | 不再需要（应用自带鉴权）；`deploy/Caddyfile.example` 留有注释占位 |
