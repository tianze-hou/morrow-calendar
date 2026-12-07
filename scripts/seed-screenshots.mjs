/** Fictional README fixtures. Only targets the dedicated local screenshot instance. */
const base = 'http://127.0.0.1:8791/api';
async function api(path, method = 'GET', body) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok || !result.ok) throw new Error(`${method} ${path}: ${JSON.stringify(result)}`);
  return result.data;
}

const status = await api('/setup/status');
if (status.authRequired) throw new Error('Use the isolated AUTH_ENABLED=false screenshot instance.');
const existing = await api('/events');
if (existing.length) throw new Error('Refusing to add fixtures to a non-empty calendar. Use a fresh screenshot database.');
const me = await api('/auth/me');
await api(`/users/${me.id}`, 'PATCH', { displayName: 'Marvin' });
for (const [username, displayName] of [['arthur', 'Arthur Dent'], ['ford', 'Ford Prefect']]) {
  await api('/users', 'POST', { username, displayName, password: crypto.randomUUID() + 'Aa7!', role: 'member' });
}
const groups = await api('/calendars');
const work = await api(`/calendars/${groups.find(group => group.isDefault).id}`, 'PATCH', { name: '工作', color: 'blue' });
const books = await api('/calendars', 'POST', { name: '下班后', color: 'purple', sortOrder: 1 });
const life = await api('/calendars', 'POST', { name: '生活', color: 'green', sortOrder: 2 });

// December 7–13, 2026. All dates are fictional, with explicit Shanghai offsets.
const samples = [
  [7, '09:30', '11:00', '打磨键盘操作', work, 'blue', '书桌', '让 n、w、? 都顺手。Don’t panic，先保存。'],
  [7, '14:00', '15:30', '补完 README 截图', work, 'blue', '', '演示数据只用虚构内容。'],
  [7, '17:00', '18:00', '散步，绕远一点', life, 'green'],
  [8, '10:00', '11:30', '修掉那个小 bug', work, 'blue'],
  [8, '13:30', '14:30', '买咖啡豆和面包', life, 'green', '街角面包店'],
  [8, '16:00', '17:30', '银河系漫游指南', books, 'purple', '窗边', '先读到第 42 页。答案有了，问题慢慢找。'],
  [9, '09:30', '11:00', '给开源项目补文档', work, 'blue'],
  [9, '14:00', '15:30', '整理本周待办', work, 'blue'],
  [9, '17:00', '18:00', '跑步 5 公里', life, 'green'],
  [10, '10:00', '11:30', '日历交互小修', work, 'blue'],
  [10, '12:00', '13:30', '午饭：宇宙尽头餐馆', life, 'green', '楼下小馆 · 靠窗那桌', '两人，别点太多。\n餐馆还在营业，宇宙的事吃完再说。\nDon’t panic.'],
  [10, '15:00', '16:30', '书店找答案：42', books, 'purple', '二手书店', '如果答案是 42，问题到底是什么？'],
  [10, '17:00', '18:00', '超市：鸡蛋、牛奶、茶', life, 'green'],
  [11, '09:30', '11:30', '收尾，周末不带 bug', work, 'blue'],
  [11, '14:00', '15:00', '备份和一周回顾', work, 'blue'],
  [11, '17:00', '18:30', '周五太空电影夜', books, 'purple', '沙发', '片单待定。爆米花不能忘。'],
  [12, '10:00', '11:30', '毛巾带好，别慌', life, 'green', '公园', '银河系搭车客周末轻装版。\n毛巾已带，地球暂不拆迁。'],
  [12, '14:00', '16:00', '和朋友喝茶', life, 'green'],
  [13, '10:00', '11:30', '洗衣服，听唱片', life, 'green'],
  [13, '15:00', '16:30', '再见，谢谢鱼', books, 'purple', '窗边', '《再见，谢谢你们的鱼》。这周不拯救宇宙，先把书签往后挪。'],
];
for (const [day, start, end, title, group, color, location, description] of samples) {
  const date = `2026-12-${String(day).padStart(2, '0')}`;
  await api('/events', 'POST', {
    title, start: `${date}T${start}:00+08:00`, end: `${date}T${end}:00+08:00`,
    calendarId: group.id, color, location, description, timezone: 'Asia/Shanghai',
  });
}
await api('/events', 'POST', {
  title: 'DON’T PANIC · 地球暂不拆迁', start: '2026-12-10T00:00:00Z',
  end: '2026-12-11T00:00:00Z', allDay: true, calendarId: life.id, color: 'yellow',
  description: '纯属虚构的演示日程。今天照常吃饭、散步、读书。',
});
await api('/settings', 'PUT', { theme: 'day', defaultView: 'week', timeFormat: '24-hour', firstDayOfWeek: 'monday' });
console.log(`Created ${samples.length + 1} fictional screenshot events.`);
