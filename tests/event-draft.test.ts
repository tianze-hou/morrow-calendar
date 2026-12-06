import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ScheduleEvent } from '../shared/types';
import { draftFromSchedule, eventInputFromDraft, type DialogDraft } from '../src/lib/event-draft';

const draft: DialogDraft = {
  id: 'evt_1', title: '  Planning  ', start: '2026-11-11T09:00', end: '2026-11-11T10:30',
  allDay: false, location: '  Room A  ', description: '  line one\nline two  ',
  color: 'green', calendarId: 'cal_1',
};

test('both write modes share field mapping, trim text and preserve local clock time', () => {
  for (const mode of ['create', 'update'] as const) {
    const input = eventInputFromDraft(draft, mode);
    assert.equal(input.title, 'Planning');
    assert.equal(input.location, 'Room A');
    assert.equal(input.description, 'line one\nline two');
    assert.equal(input.color, 'green');
    assert.equal(input.calendarId, 'cal_1');
    assert.equal(input.allDay, false);
    assert.match(input.start, /^2026-11-11T09:00:00[+-]\d{2}:\d{2}$/);
    assert.match(input.end, /^2026-11-11T10:30:00[+-]\d{2}:\d{2}$/);
    assert.equal(new Date(input.end).getTime() - new Date(input.start).getTime(), 90 * 60_000);
    assert.equal('id' in input, false);
    assert.equal('timezone' in input, false);
  }
});

test('create omits empty optional text while update explicitly clears it after JSON serialization', () => {
  const empty = { ...draft, location: '  ', description: '\n ', calendarId: '' };
  const created = JSON.parse(JSON.stringify(eventInputFromDraft(empty, 'create')));
  const updated = JSON.parse(JSON.stringify(eventInputFromDraft(empty, 'update')));
  assert.equal('location' in created, false);
  assert.equal('description' in created, false);
  assert.equal(updated.location, '');
  assert.equal(updated.description, '');
  assert.equal('calendarId' in created, false);
  assert.equal('calendarId' in updated, false);
});

test('conversion leaves the input unchanged and does not adjust all-day boundaries', () => {
  const allDay = Object.freeze({ ...draft, allDay: true, start: '2026-11-11T00:00', end: '2026-11-12T00:00' });
  for (const mode of ['create', 'update'] as const) {
    const input = eventInputFromDraft(allDay, mode);
    assert.equal(input.allDay, true);
    assert.match(input.start, /^2026-11-11T00:00:00[+-]/);
    assert.match(input.end, /^2026-11-12T00:00:00[+-]/);
  }
  assert.equal(allDay.title, '  Planning  ');
  assert.equal(allDay.location, '  Room A  ');
});

test('schedule-to-draft mapping preserves identity/group and supplies optional defaults', () => {
  const event: ScheduleEvent = {
    id: 'evt_1', ownerId: 'usr_1', title: 'Planning',
    start: new Date(2026, 10, 11, 9).toISOString(),
    end: new Date(2026, 10, 11, 10, 30).toISOString(),
    allDay: false, calendarId: 'cal_1', timezone: 'Asia/Shanghai',
    rrule: null, exdates: [], deletedAt: null, version: 3,
    createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
  };
  assert.deepEqual(draftFromSchedule(event), {
    id: 'evt_1', title: 'Planning', start: '2026-11-11T09:00', end: '2026-11-11T10:30',
    allDay: false, calendarId: 'cal_1', color: 'blue', location: '', description: '',
  });
  const populated = draftFromSchedule({ ...event, color: 'red', location: 'Room', description: 'Notes', allDay: true });
  assert.equal(populated.color, 'red');
  assert.equal(populated.location, 'Room');
  assert.equal(populated.description, 'Notes');
  assert.equal(populated.allDay, true);
});
