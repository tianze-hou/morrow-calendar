import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ApiError, events, type ListParams } from '../src/api/client';
import { trashSummary } from '../src/lib/trash-summary';

function rows(count: number, offset = 0) {
  return Array.from({ length: count }, (_, index) => ({ id: `evt_${offset + index}` }));
}

function response(data: unknown, meta?: Record<string, unknown>, status = 200) {
  return new Response(JSON.stringify({ ok: true, data, ...(meta ? { meta } : {}) }), {
    status, headers: { 'content-type': 'application/json' },
  });
}

test('loads 201 and 501 events past the default 200-row page without changing single-page list', async (t) => {
  for (const total of [201, 501]) {
    const offsets: number[] = [];
    t.mock.method(globalThis, 'fetch', async (input: string) => {
      const url = new URL(input, 'http://mock.invalid');
      const offset = Number(url.searchParams.get('offset') ?? 0);
      offsets.push(offset);
      return response(rows(Math.min(200, total - offset), offset), { total, limit: 200, offset });
    });
    const result = await events.listAll();
    assert.equal(result.length, total);
    assert.equal(new Set(result.map(event => event.id)).size, total);
    assert.equal(result.at(-1)?.id, `evt_${total - 1}`);
    assert.deepEqual(offsets, total === 201 ? [0, 200] : [0, 200, 400]);
    offsets.length = 0;
    const page = await events.list({ offset: 200 });
    assert.equal(page.length, Math.min(200, total - 200));
    assert.deepEqual(offsets, [200]);
  }
});

test('every page preserves query filters and uses actual returned length even when shorter than limit', async (t) => {
  const urls: URL[] = [];
  const params: Omit<ListParams, 'offset'> = {
    from: '2026-11-01T00:00:00+08:00', to: '2026-12-01T00:00:00+08:00',
    q: 'a & b', calendarIds: ['cal_a', 'cal_b'], deleted: true, limit: 500,
  };
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    const url = new URL(input, 'http://mock.invalid');
    urls.push(url);
    const offset = Number(url.searchParams.get('offset'));
    return response(rows(Math.min(200, 501 - offset), offset), { total: 501, offset, limit: 200 });
  });
  assert.equal((await events.listAll(params)).length, 501);
  assert.deepEqual(urls.map(url => url.searchParams.get('offset')), ['0', '200', '400']);
  for (const url of urls) {
    assert.equal(url.pathname, '/api/events');
    assert.equal(url.searchParams.get('from'), params.from);
    assert.equal(url.searchParams.get('to'), params.to);
    assert.equal(url.searchParams.get('q'), params.q);
    assert.equal(url.searchParams.get('calendar_ids'), 'cal_a,cal_b');
    assert.equal(url.searchParams.get('deleted'), 'true');
    assert.equal(url.searchParams.get('limit'), '500');
  }
  assert.deepEqual(params.calendarIds, ['cal_a', 'cal_b']);
});

test('500-row pages still load entry 501, while an exact total avoids an unnecessary trailing request', async (t) => {
  for (const total of [500, 501]) {
    const offsets: number[] = [];
    t.mock.method(globalThis, 'fetch', async (input: string) => {
      const url = new URL(input, 'http://mock.invalid');
      const offset = Number(url.searchParams.get('offset'));
      offsets.push(offset);
      assert.equal(url.searchParams.get('limit'), '500');
      return response(rows(Math.min(500, total - offset), offset), { total, offset, limit: 500 });
    });
    assert.equal((await events.listAll({ limit: 500 })).length, total);
    assert.deepEqual(offsets, total === 500 ? [0] : [0, 500]);
  }
});

test('empty calendar selection and different filters are not dropped or reused between loads', async (t) => {
  const urls: URL[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    urls.push(new URL(input, 'http://mock.invalid'));
    return response([], { total: 0, offset: 0 });
  });
  await events.listAll({ calendarIds: [], from: '2026-01-01', q: 'first', deleted: true });
  await events.listAll({ calendarIds: ['second'], to: '2026-02-01' });
  assert.equal(urls[0].searchParams.get('calendar_ids'), '');
  assert.equal(urls[0].searchParams.get('q'), 'first');
  assert.equal(urls[0].searchParams.get('deleted'), 'true');
  assert.equal(urls[1].searchParams.get('calendar_ids'), 'second');
  assert.equal(urls[1].searchParams.get('to'), '2026-02-01');
  for (const key of ['from', 'q', 'deleted']) assert.equal(urls[1].searchParams.has(key), false);
});

test('filter arrays are snapshotted for the duration of a load', async (t) => {
  const params = { calendarIds: ['original'] };
  const groups: Array<string | null> = [];
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    const url = new URL(input, 'http://mock.invalid');
    groups.push(url.searchParams.get('calendar_ids'));
    params.calendarIds[0] = 'changed';
    const offset = Number(url.searchParams.get('offset'));
    return response(rows(1, offset), { total: 2, offset });
  });
  await events.listAll(params);
  assert.deepEqual(groups, ['original', 'original']);
});

test('without meta, keeps loading after short pages until an empty page proves exhaustion', async (t) => {
  const offsets: number[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    const offset = Number(new URL(input, 'http://mock.invalid').searchParams.get('offset'));
    offsets.push(offset);
    return response(rows(Math.max(0, Math.min(2, 5 - offset)), offset));
  });
  assert.equal((await events.listAll({ limit: 200 })).length, 5);
  assert.deepEqual(offsets, [0, 2, 4, 5]);
});

test('empty initial pages are complete only when total is zero or absent', async (t) => {
  for (const meta of [undefined, { total: 0, offset: 0 }]) {
    t.mock.method(globalThis, 'fetch', async () => response([], meta));
    assert.deepEqual(await events.listAll(), []);
  }
  t.mock.method(globalThis, 'fetch', async () => response([], { total: 1, offset: 0 }));
  await assert.rejects(() => events.listAll(), ApiError);
});

test('an empty intermediate page rejects instead of returning a partial range', async (t) => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => calls++ === 0
    ? response(rows(200), { total: 501, offset: 0 })
    : response([], { total: 501, offset: 200 }));
  await assert.rejects(() => events.listAll(), (error: unknown) => {
    assert.ok(error instanceof ApiError);
    assert.match(error.message, /完整加载/);
    return true;
  });
  assert.equal(calls, 2);
});

test('duplicate pages without metadata cannot loop forever or silently duplicate events', async (t) => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls += 1; return response(rows(200)); });
  await assert.rejects(() => events.listAll(), ApiError);
  assert.equal(calls, 2);
});

test('overlapping pages and duplicate ids within a page fail closed', async (t) => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => calls++ === 0
    ? response(rows(200), { total: 501 })
    : response(rows(200, 199), { total: 501 }));
  await assert.rejects(() => events.listAll(), ApiError);
  t.mock.method(globalThis, 'fetch', async () => response([{ id: 'same' }, { id: 'same' }], { total: 2 }));
  await assert.rejects(() => events.listAll(), ApiError);
});

test('inconsistent offsets, malformed totals/data and changed totals cannot masquerade as complete', async (t) => {
  for (const meta of [{ total: 1, offset: 1 }, { total: -1 }, { total: '1' }, { total: 0 }, { total: 1.5 }]) {
    t.mock.method(globalThis, 'fetch', async () => response(rows(1), meta));
    await assert.rejects(() => events.listAll(), ApiError);
  }
  for (const data of [null, {}, [null], [{ title: 'missing id' }]]) {
    t.mock.method(globalThis, 'fetch', async () => response(data));
    await assert.rejects(() => events.listAll(), ApiError);
  }
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => calls++ === 0
    ? response(rows(200), { total: 501, offset: 0 })
    : response(rows(200, 200), { total: 502, offset: 200 }));
  await assert.rejects(() => events.listAll(), ApiError);
  assert.equal(calls, 2);
});

test('mid-load HTTP, non-JSON and network failures reject with the original ApiError contract', async (t) => {
  for (const failure of ['auth', 'html', 'network']) {
    let calls = 0;
    t.mock.method(globalThis, 'fetch', async () => {
      calls += 1;
      if (calls === 1) return response(rows(200), { total: 501, offset: 0 });
      if (failure === 'network') throw new TypeError('offline');
      if (failure === 'html') return new Response('gateway', { status: 502 });
      return new Response(JSON.stringify({ ok: false, error: { code: 'UNAUTHORIZED', message: 'expired' } }), { status: 401 });
    });
    await assert.rejects(() => events.listAll(), (error: unknown) => {
      assert.ok(error instanceof ApiError);
      assert.equal(error.status, failure === 'auth' ? 401 : failure === 'html' ? 502 : 0);
      assert.equal(error.isAuthError, failure === 'auth');
      return true;
    });
    assert.equal(calls, 2);
  }
});

test('infinite new pages without metadata hit a request safety bound rather than return partial data', async (t) => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => response(rows(1, calls++)));
  await assert.rejects(() => events.listAll(), ApiError);
  assert.equal(calls, 1000);
});

test('trash summary uses all 501 entries for confirmation while reporting only 500 loaded', () => {
  const summary = trashSummary(500, 501);
  assert.equal(summary.total, 501);
  assert.equal(summary.countLabel, '共 501 条（已加载 500 条）');
  assert.match(summary.confirmation, /全部 501 条/);
  assert.match(summary.confirmation, /包含未加载/);
  assert.doesNotMatch(summary.confirmation, /上方|全部 500 条/);
  assert.equal(trashSummary(0, 0).countLabel, '共 0 条');
  assert.equal(trashSummary(1, 1).countLabel, '共 1 条');
});

test('missing or invalid trash totals never claim the visible count is the deletion count', () => {
  for (const total of [undefined, null, '501', -1, 499, 500.5, Number.NaN]) {
    const summary = trashSummary(500, total);
    assert.equal(summary.total, null);
    assert.equal(summary.countLabel, '已加载 500 条（总数未知）');
    assert.match(summary.confirmation, /全部日程（总数未知/);
    assert.match(summary.confirmation, /包含未加载/);
  }
});
