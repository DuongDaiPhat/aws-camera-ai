// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { beforeEach, afterEach, it, expect, vi } from 'vitest';
import { NotificationBell } from './NotificationBell';
import { toUIEventItem } from '@/lib/events-client';
let root: Root, host: HTMLDivElement;
const detail = vi.fn(),
  all = vi.fn(),
  retry = vi.fn();
const events = Array.from({ length: 7 }, (_, i) =>
  toUIEventItem({
    id: `e${i}`,
    detectedAt: `2026-11-16T10:0${i}:00Z`,
    eventType: 'UNKNOWN_PERSON',
    priority: i === 0 ? 'P3' : 'P1',
    status: 'NOTIFIED',
    camera: { id: `c${i}`, name: `Cam ${i}` },
  }),
);
beforeEach(() => {
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
    value: true,
    configurable: true,
  });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  vi.clearAllMocks();
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});
const button = (text: string) =>
  Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(
    (b) => b.textContent === text || b.getAttribute('aria-label') === text,
  )!;
async function render(props: Partial<React.ComponentProps<typeof NotificationBell>> = {}) {
  await act(async () =>
    root.render(
      <NotificationBell
        events={events}
        now={Date.parse('2026-11-16T10:10:00Z')}
        onViewDetail={detail}
        onViewAll={all}
        onRetry={retry}
        {...props}
      />,
    ),
  );
}
async function click(text: string) {
  await act(async () => button(text).click());
}
it('shows five newest, opens details and navigates to all notifications', async () => {
  await render();
  await click('Thông báo mới nhất');
  const rows = document.querySelectorAll('li');
  expect(rows).toHaveLength(5);
  expect(rows[0]!.textContent).toContain('Cam 6');
  await act(async () => rows[0]!.querySelector('button')!.click());
  expect(detail).toHaveBeenCalledWith(events[6]);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  await click('Thông báo mới nhất');
  await click('Xem tất cả');
  expect(all).toHaveBeenCalledOnce();
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});
it('closes on outside interaction and critical alert, handles retry/empty', async () => {
  await render({ error: 'Mất kết nối' });
  await click('Thông báo mới nhất');
  await click('Thử lại');
  expect(retry).toHaveBeenCalledOnce();
  await act(async () =>
    document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })),
  );
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  await render({ events: [] });
  await click('Thông báo mới nhất');
  expect(document.body.textContent).toContain('Không có thông báo mới');
  await render({ disabled: true });
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(button('Thông báo mới nhất').disabled).toBe(true);
});

it('restores bell focus on Escape and excludes resolved or routine events from pending', async () => {
  await render({
    events: [{ ...events[0]!, priority: 'P3' }, { ...events[1]!, status: 'RESOLVED' }, events[2]!],
  });
  await click('Thông báo mới nhất');
  expect(document.querySelector('[role="dialog"]')!.textContent).toContain('1 cần xử lý');
  await act(async () =>
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })),
  );
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(document.activeElement).toBe(button('Thông báo mới nhất'));
});

it('promotes P0 only while within three hours and reorders on expiry without marking it read', async () => {
  const expiresAt = Date.parse('2026-11-16T10:10:00Z');
  const p0 = toUIEventItem({
    id: 'old-fire',
    eventType: 'FIRE_SMOKE_DETECTED',
    priority: 'P0',
    status: 'ESCALATED',
    detectedAt: new Date(expiresAt - 10800000).toISOString(),
  });
  const notifications = [events[6]!, p0];
  await render({ events: notifications, now: expiresAt - 1 });
  await click('Thông báo mới nhất');
  let rows = Array.from(document.querySelectorAll('li button'));
  expect(rows[0]?.getAttribute('data-alert')).toBe('urgent');
  expect(rows[0]?.textContent).toContain('Phát hiện lửa');

  await render({ events: notifications, now: expiresAt });
  rows = Array.from(document.querySelectorAll('li button'));
  expect(rows[0]?.textContent).toContain('Cam 6');
  expect(rows[1]?.hasAttribute('data-alert')).toBe(false);
  expect(rows[1]?.textContent).toContain('Đã xử lý');
  expect(rows[1]?.getAttribute('data-unread')).toBe('true');

  await render({ events: notifications, now: expiresAt, readIds: new Set([p0.id]) });
  expect(document.querySelectorAll('li button')[1]?.hasAttribute('data-unread')).toBe(false);
});

it('shows unread badge count for active P3 person notifications and updates when read', async () => {
  const now = Date.parse('2026-11-16T10:10:00Z');
  const p3Events = Array.from({ length: 3 }, (_, i) =>
    toUIEventItem({
      id: `person-${i}`,
      detectedAt: `2026-11-16T10:0${i}:00Z`,
      eventType: 'PERSON_DETECTED',
      priority: 'P3',
      status: 'DETECTED',
      camera: { id: 'c1', name: 'Camera thu nghiem' },
    }),
  );

  await render({ events: p3Events, now, readIds: new Set() });
  expect(button('Thông báo mới nhất').textContent).toContain('3');

  await click('Thông báo mới nhất');
  expect(document.querySelector('[role="dialog"]')!.textContent).toContain('3 chưa đọc');

  await render({ events: p3Events, now, readIds: new Set(['person-0']) });
  expect(button('Thông báo mới nhất').textContent).toContain('2');

  await render({
    events: p3Events,
    now,
    readIds: new Set(['person-0', 'person-1', 'person-2']),
  });
  expect(button('Thông báo mới nhất').textContent).toBe('');
});

it('counts unread P3 LOGGED_ONLY person notifications in bell badge while excluding them from pending', async () => {
  const now = Date.parse('2026-11-16T10:10:00Z');
  const loggedOnlyP3 = [
    toUIEventItem({
      id: 'person-log-1',
      detectedAt: '2026-11-16T10:01:00Z',
      eventType: 'PERSON_DETECTED',
      priority: 'P3',
      status: 'LOGGED_ONLY',
      camera: { id: 'c1', name: 'Camera thu nghiem' },
    }),
    toUIEventItem({
      id: 'person-log-2',
      detectedAt: '2026-11-16T10:02:00Z',
      eventType: 'PERSON_DETECTED',
      priority: 'P3',
      status: 'LOGGED_ONLY',
      camera: { id: 'c1', name: 'Camera thu nghiem' },
    }),
    toUIEventItem({
      id: 'person-log-false-alarm',
      detectedAt: '2026-11-16T10:03:00Z',
      eventType: 'PERSON_DETECTED',
      priority: 'P3',
      status: 'LOGGED_ONLY',
      isFalseAlarm: true,
      camera: { id: 'c1', name: 'Camera thu nghiem' },
    }),
  ];

  await render({ events: loggedOnlyP3, now, readIds: new Set() });
  expect(button('Thông báo mới nhất').textContent).toContain('2');

  await click('Thông báo mới nhất');
  const dialog = document.querySelector('[role="dialog"]')!;
  expect(dialog.textContent).toContain('2 chưa đọc');
  expect(dialog.textContent).not.toContain('cần xử lý');

  await render({ events: loggedOnlyP3, now, readIds: new Set(['person-log-1']) });
  expect(button('Thông báo mới nhất').textContent).toContain('1');

  await render({
    events: loggedOnlyP3,
    now,
    readIds: new Set(['person-log-1', 'person-log-2']),
  });
  expect(button('Thông báo mới nhất').textContent).toBe('');
});
