/** 列表可能被服务端截断；清空作用于全部回收站，不能用已加载条数表示删除范围。 */
export function trashSummary(loaded: number, rawTotal: unknown) {
  const total = typeof rawTotal === 'number' && Number.isSafeInteger(rawTotal) && rawTotal >= loaded
    ? rawTotal
    : null;
  return {
    total,
    countLabel: total === null
      ? `已加载 ${loaded} 条（总数未知）`
      : total > loaded ? `共 ${total} 条（已加载 ${loaded} 条）` : `共 ${total} 条`,
    confirmation: total === null
      ? '将永久删除回收站中的全部日程（总数未知，包含未加载的日程），无法恢复。再次点击按钮确认。'
      : `将永久删除回收站中的全部 ${total} 条日程${total > loaded ? '（包含未加载的日程）' : ''}，无法恢复。再次点击按钮确认。`,
  };
}
