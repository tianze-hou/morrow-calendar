import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  api, ApiError, auth, calendars, downloadIcs, events, settings,
} from '../src/api/client';
import { eventInputFromDraft, type DialogDraft } from '../src/lib/event-draft';

const readers = {
  plain: () => auth.status(),
  meta: () => settings.get(),
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

test('plain and meta projections share data, with absent meta defaulting to an empty object', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => json({ ok: true, data: { value: 42 }, meta: { source: 'stored' } }));
  assert.deepEqual(await readers.plain(), { value: 42 });
  assert.deepEqual(await readers.meta(), { data: { value: 42 }, meta: { source: 'stored' } });
  t.mock.method(globalThis, 'fetch', async () => json({ ok: true, data: null }));
  assert.equal(await readers.plain(), null);
  assert.deepEqual(await readers.meta(), { data: null, meta: {} });
});

for (const [name, read] of Object.entries(readers)) {
  test(`${name}: preserves server errors, details, hints and authentication detection`, async (t) => {
    const details = [{ field: 'title', message: 'required' }];
    t.mock.method(globalThis, 'fetch', async () => json({
      ok: false,
      error: { code: 'UNAUTHORIZED', message: 'session expired', details, hint: 'log in' },
    }, 401));
    await assert.rejects(read, (error: unknown) => {
      assert.ok(error instanceof ApiError);
      assert.equal(error.message, 'session expired');
      assert.equal(error.code, 'UNAUTHORIZED');
      assert.equal(error.status, 401);
      assert.equal(error.isAuthError, true);
      assert.deepEqual(error.details, details);
      assert.equal(error.hint, 'log in');
      return true;
    });
  });

  test(`${name}: rejects HTTP errors even when their envelope claims success`, async (t) => {
    t.mock.method(globalThis, 'fetch', async () => json({ ok: true, data: 'unexpected' }, 401));
    await assert.rejects(read, (error: unknown) => {
      assert.ok(error instanceof ApiError);
      assert.equal(error.status, 401);
      assert.equal(error.code, 'INTERNAL_ERROR');
      assert.equal(error.isAuthError, true);
      return true;
    });
  });

  test(`${name}: rejects failure envelopes even on HTTP 200`, async (t) => {
    t.mock.method(globalThis, 'fetch', async () => json({
      ok: false, error: { code: 'VALIDATION_FAILED', message: 'bad input' },
    }));
    await assert.rejects(read, (error: unknown) => {
      assert.ok(error instanceof ApiError);
      assert.equal(error.code, 'VALIDATION_FAILED');
      assert.equal(error.status, 200);
      assert.equal(error.isAuthError, false);
      return true;
    });
  });

  test(`${name}: non-JSON errors and successes produce ApiError with the HTTP status`, async (t) => {
    for (const status of [200, 401, 502]) {
      t.mock.method(globalThis, 'fetch', async () => new Response('<html>gateway</html>', { status }));
      await assert.rejects(read, (error: unknown) => {
        assert.ok(error instanceof ApiError);
        assert.equal(error.status, status);
        assert.equal(error.code, 'INTERNAL_ERROR');
        assert.match(error.message, /非 JSON/);
        assert.equal(error.isAuthError, status === 401);
        return true;
      });
    }
  });

  test(`${name}: malformed JSON envelopes cannot silently resolve or throw TypeError`, async (t) => {
    for (const body of [null, [], {}, { ok: true }, { ok: 'true', data: 1 },
      { ok: true, data: 1, meta: [] }, { ok: false },
      { ok: false, error: { code: 1, message: 'bad' } },
      { ok: false, error: { code: 'INVALID_REQUEST', message: 'bad', details: [null] } }]) {
      t.mock.method(globalThis, 'fetch', async () => json(body));
      await assert.rejects(read, (error: unknown) => {
        assert.ok(error instanceof ApiError);
        assert.equal(error.status, 200);
        assert.match(error.message, /无效响应/);
        return true;
      });
    }
  });

  test(`${name}: network failures use the same ApiError contract`, async (t) => {
    t.mock.method(globalThis, 'fetch', async () => { throw new TypeError('offline'); });
    await assert.rejects(read, (error: unknown) => {
      assert.ok(error instanceof ApiError);
      assert.equal(error.status, 0);
      assert.equal(error.code, 'INTERNAL_ERROR');
      assert.equal(error.message, 'offline');
      assert.equal(error.isAuthError, false);
      return true;
    });
  });
}

test('existing API aliases, URLs, cookies, JSON methods and return shapes remain usable', async (t) => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return json({ ok: true, data: { saved: true } });
  });
  assert.equal(api, events);
  assert.deepEqual(await events.update('evt_1', { location: '', description: '' }), { saved: true });
  assert.deepEqual(await calendars.list(), { data: { saved: true }, meta: {} });
  await auth.login('user', 'test-only-value');
  await events.list({ calendarIds: [] });
  assert.deepEqual(calls.map(call => call.url), [
    '/api/events/evt_1', '/api/calendars', '/api/auth/login', '/api/events?calendar_ids=',
  ]);
  assert.equal(calls[0].init?.method, 'PATCH');
  assert.deepEqual(JSON.parse(String(calls[0].init?.body)), { location: '', description: '' });
  assert.equal(calls[2].init?.method, 'POST');
  assert.deepEqual(JSON.parse(String(calls[2].init?.body)), { username: 'user', password: 'test-only-value' });
  for (const call of calls) {
    assert.equal(call.init?.credentials, 'include');
    assert.equal(new Headers(call.init?.headers).get('content-type'), 'application/json');
  }
});

test('draft create/update conversions reach HTTP bodies with distinct empty-text semantics', async (t) => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return json({ ok: true, data: { dryRun: false, result: { id: 'evt_1' } } });
  });
  const draft: DialogDraft = {
    id: 'evt_1', title: '  Meeting  ', start: '2026-11-11T09:00', end: '2026-11-11T10:00',
    allDay: false, location: ' ', description: '\n', color: 'blue', calendarId: 'cal_1',
  };
  await events.create(eventInputFromDraft(draft, 'create'));
  await events.update(draft.id!, eventInputFromDraft(draft, 'update'));
  const created = JSON.parse(String(calls[0].init?.body));
  const updated = JSON.parse(String(calls[1].init?.body));
  assert.equal(calls[0].url, '/api/events');
  assert.equal(calls[0].init?.method, 'POST');
  assert.equal(calls[1].url, '/api/events/evt_1');
  assert.equal(calls[1].init?.method, 'PATCH');
  assert.equal(created.title, 'Meeting');
  assert.equal('location' in created, false);
  assert.equal('description' in created, false);
  assert.equal(updated.location, '');
  assert.equal(updated.description, '');
});

test('ICS download keeps binary success and RFC 5987 filenames on the shared transport', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('BEGIN:VCALENDAR\r\n', {
    headers: { 'content-disposition': "attachment; filename=fallback.ics; filename*=UTF-8''%E6%97%A5%E7%A8%8B.ics" },
  }));
  const result = await downloadIcs({ ids: ['evt_1', 'evt_2'], calendarId: 'cal_1' });
  assert.equal(await result.blob.text(), 'BEGIN:VCALENDAR\r\n');
  assert.equal(result.filename, '日程.ics');
  assert.equal(fetch.mock.calls[0].arguments[0], '/api/export/events.ics?calendar_id=cal_1&ids=evt_1%2Cevt_2');
  assert.equal(fetch.mock.calls[0].arguments[1]?.credentials, 'include');
});

test('ICS error responses reuse JSON error handling, including non-JSON authentication failures', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => json({
    ok: false, error: { code: 'FORBIDDEN', message: 'denied', hint: 'ask owner' },
  }, 403));
  await assert.rejects(() => downloadIcs(), (error: unknown) => {
    assert.ok(error instanceof ApiError);
    assert.equal(error.status, 403);
    assert.equal(error.hint, 'ask owner');
    return true;
  });
  t.mock.method(globalThis, 'fetch', async () => new Response('expired', { status: 401 }));
  await assert.rejects(() => downloadIcs(), (error: unknown) => {
    assert.ok(error instanceof ApiError);
    assert.equal(error.isAuthError, true);
    assert.match(error.message, /非 JSON/);
    return true;
  });
});
