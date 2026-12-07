# README 截图复拍

截图来自本地生产构建，使用独立 SQLite 演示库。所有日程与账号均为虚构内容，日期固定在 2026 年 12 月 7–13 日，分组为「工作 / 下班后 / 生活」。

先运行 `npm ci`、`npm run build`。Windows PowerShell 启动演示实例：

```powershell
$env:PORT='8791'
$env:DB_PATH='data/screenshots/demo.db'
$env:AUTH_ENABLED='false'
$env:ADMIN_USERNAME='local'
$env:NODE_ENV='production'
node dist-server/index.mjs
```

在另一个终端运行 `node scripts/seed-screenshots.mjs`。脚本只连接 `127.0.0.1:8791`，要求免登录且没有日程；复拍请使用新的演示库路径，不要清空自己的库。演示口令随机生成且不输出，截图不需要登录或令牌。服务启动横幅可能含自动生成的演示口令，不要把终端拍进去。

打开 <http://127.0.0.1:8791>，导航到演示周。桌面实际 CSS 视口为 1440×960，手机为 390×844，截图前用 `innerWidth` / `innerHeight` 核实。字体使用应用原有字体，不添加设备外框或宣传性叠字。当前图片为原始视口 PNG。

- `week.png`：白日周视图，滚动到约 09:00，保留侧栏和全天事项。
- `mobile.png`：白日、12 月 10 日日视图，滚动到约 09:00，完整显示四条定时日程。
- `event-dialog.png`：新建草稿「午饭前喝杯茶」，12 月 10 日 11:30–12:30，生活分组，地点「宇宙尽头餐馆 · 靠窗那桌」。备注为「带上《银河系漫游指南》。／答案是 42，午饭吃什么还没想好。／Don’t panic，先把时间排开。」不保存草稿。
- `settings.png`：设置的外观页，白日主题。
- `settings-users.png`：设置的用户页，展示 Marvin、Arthur Dent、Ford Prefect；新建用户表单保持空白。免登录实例的 Marvin 内部用户名为 `local`。
- `agenda-night.png`：保存黑夜配色，再切换到日程列表，展示整周。
- `setup.png`：另开空库实例（例如端口 8792、`DB_PATH=data/screenshots/setup.db`、`AUTH_ENABLED=true`、`ADMIN_USERNAME=marvin`），显示名填 Marvin，两个口令框留空，不提交初始化。

应用会缓存设置，切换主题后通过设置页保存；切换视图后确认工具栏选中状态，再截图。当前时间标记随拍摄时间变化，不伪造时钟。截图完成后关闭浏览器标签并停止演示服务；`data/` 已被 Git 忽略，不提交数据库。
