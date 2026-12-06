import dayjs from 'dayjs';
import type { CreateEventInput, EventColor, ScheduleEvent } from '../../shared/types';

export interface DialogDraft {
  /** 有 id 表示编辑，无 id 表示新建。 */
  id?: string;
  title: string;
  allDay: boolean;
  /** datetime-local 使用浏览器本地时间；保持既有时区与全天语义。 */
  start: string;
  end: string;
  location: string;
  description: string;
  color: EventColor;
  calendarId: string;
}

/** 领域对象 → 编辑草稿。 */
export function draftFromSchedule(event: ScheduleEvent): DialogDraft {
  return {
    id: event.id,
    title: event.title,
    allDay: event.allDay,
    start: dayjs(event.start).format('YYYY-MM-DDTHH:mm'),
    end: dayjs(event.end).format('YYYY-MM-DDTHH:mm'),
    location: event.location ?? '',
    description: event.description ?? '',
    color: event.color ?? 'blue',
    calendarId: event.calendarId,
  };
}

/** 编辑清空字段必须传空串；省略字段对 PATCH 表示保留原值。 */
export function eventInputFromDraft(draft: DialogDraft, mode: 'create' | 'update'): CreateEventInput {
  return {
    title: draft.title.trim(),
    start: dayjs(draft.start).format('YYYY-MM-DDTHH:mm:ssZ'),
    end: dayjs(draft.end).format('YYYY-MM-DDTHH:mm:ssZ'),
    allDay: draft.allDay,
    location: mode === 'update' ? draft.location.trim() : draft.location.trim() || undefined,
    description: mode === 'update' ? draft.description.trim() : draft.description.trim() || undefined,
    color: draft.color,
    calendarId: draft.calendarId || undefined,
  };
}
