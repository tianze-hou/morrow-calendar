# 数据安全：备份与冒烟测试

`npm run test:data-safety` 跑的是离线数据行为测试（需要 Node 的 `node:sqlite`、Bash 和 gzip）。Windows 下默认走 Git Bash，可以用 `BASH_BIN` 覆盖。不连生产环境，不用真实数据。

Node 版本要求：`^22.13.0 || >=24.0.0`（22.13 是第一个不用 flag 就能用 `node:sqlite` 的版本）。

## 备份机制

数据库路径由 `DB_PATH` 决定。没设的话默认是 `${DATA_DIR:-/var/lib/morrow-calendar}/calendar.db`。设了 `DB_PATH` 就不看 `DATA_DIR`。注意 `backup.sh` 不会读 env 文件，cron 里要自己传环境变量。

备份流程：

1. 源文件必须已存在且非空，不会因为路径不存在就默默建一个空库
2. 有 sqlite3 CLI 就用 `.backup`，没有就用 Node 的 `VACUUM INTO`。两种方式都能在服务运行时安全快照
3. 快照放到私有的临时目录里，跑 `PRAGMA integrity_check`
4. 通过就 gzip 压缩，原子重命名到备份目录；没通过就不发布
5. 过期清理只删备份目录里匹配 `calendar-*.db.gz` 的常规文件，不碰子目录和其他文件

**注意：** 备份捕获的是快照那一刻已提交的数据。快照之后的写入不在备份里。恢复备份会丢掉快照之后的改动，恢复之前先停服务，别直接往活跃的库文件上写。

升级脚本（`update-from-github.sh`）会先下载目标版本的代码，然后调目标版本自带的 `backup.sh`，而不是调服务器上已装的旧版本。这样即使是第一次从很老的版本升级，备份逻辑也是对的。找不到备份入口或数据库文件就中止升级，不会硬着头皮继续。`--no-backup` 是运维手动跳过用的，正常升级别用它。

## 冒烟测试隔离

`npm run smoke` 的安全措施：

- 每次都在仓库外的临时目录里建新库，绑 `127.0.0.1` 的随机端口
- 在加载任何应用模块之前就覆盖 `DB_PATH`，不可能碰到真实数据
- 只清理自己创建的临时目录，不删继承来的路径、附属文件、或父目录下的 `data/`
- `SCHEDULE_API_BASE` 存在（哪怕是空字符串）就直接拒绝启动，防止测试打到远端

## 测试覆盖

具体跑了什么：

- 在临时 WAL 库上做并发写入，验证数据完整和 ID/时间戳稳定
- `DB_PATH` 优先级高于 `DATA_DIR`；路径里有空格和引号也能正常备份
- 源文件缺失、为空、损坏时不会产出备份
- 在离线环境里跑升级脚本的备份阶段，验证路径传递和错误拦截
- 完整冒烟 + 继承数据库不被篡改的字节级校验

测试会自动选择和生产一样的后端（有 sqlite3 CLI 就用 `.backup`，没有就用 Node）。两种都需要覆盖到的话，在两种环境里各跑一次。

## 验证记录（2026-12-06）

在隔离 worktree `refactor/data-safety` 上做的，基于 `c549703`：

- Node 26.12.1 / SQLite 3.54.0 / Git Bash on Windows
- `npm run test:data-safety`：6 个测试全过（含完整本地冒烟）
- `npm run typecheck`：通过
- `bash -n deploy/backup.sh` 和 `bash -n deploy/update-from-github.sh`：语法检查通过
- 本机没装 sqlite3 CLI，所以实际跑的是 Node `VACUUM INTO` 路径
