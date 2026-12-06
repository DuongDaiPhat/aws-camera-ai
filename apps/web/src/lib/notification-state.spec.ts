import { describe, expect, it } from 'vitest';
import {
  isPriorityNotification,
  nextNotificationExpiry,
  notificationExpiresAt,
  notificationState,
} from './notification-state';
import { toUIEventItem } from './events-client';
import type { UIEventItem } from '@/types';

function makeEvent(overrides: Partial<UIEventItem> = {}): UIEventItem {
  return {
    ...toUIEventItem({
      id: 'evt-1',
      status: 'NOTIFIED',
      priority: 'P1',
      eventType: 'FALL_DETECTED',
      detectedAt: '2026-10-27T10:00:00.000Z',
      camera: { id: 'c1', name: 'Cam 1' },
    }),
    ...overrides,
  };
}

describe('notification-state helpers', () => {
  const detectedMs = Date.parse('2026-10-27T10:00:00.000Z');

  it('computes priority eligibility and expiry timestamps', () => {
    expect(
      isPriorityNotification(makeEvent({ priority: 'P1', status: 'NOTIFIED' }), detectedMs),
    ).toBe(true);
    expect(
      isPriorityNotification(makeEvent({ priority: 'P3', status: 'NOTIFIED' }), detectedMs),
    ).toBe(false);
    expect(
      isPriorityNotification(makeEvent({ priority: 'P0', status: 'RESOLVED' }), detectedMs),
    ).toBe(false);
    expect(
      isPriorityNotification(makeEvent({ priority: 'P1', isFalseAlarm: true }), detectedMs),
    ).toBe(false);
    expect(
      isPriorityNotification(makeEvent({ priority: 'P1', status: 'AI_FAILED' }), detectedMs),
    ).toBe(false);

    const priorityEv = makeEvent({ eventType: 'FALL_DETECTED', priority: 'P1' });
    expect(notificationExpiresAt(priorityEv)).toBe(detectedMs + 8 * 60 * 60 * 1000);

    const fireEv = makeEvent({ eventType: 'FIRE_SMOKE_DETECTED', priority: 'P0' });
    expect(notificationExpiresAt(fireEv)).toBe(detectedMs + 3 * 60 * 60 * 1000);

    expect(Number.isNaN(notificationExpiresAt(makeEvent({ detectedAt: 'invalid-date' })))).toBe(
      true,
    );
  });

  it('derives notificationState for done, pending, and logged (explicit or expired)', () => {
    expect(notificationState(makeEvent({ status: 'RESOLVED' }), detectedMs)).toBe('done');
    expect(notificationState(makeEvent({ status: 'CLOSED' }), detectedMs)).toBe('done');
    expect(notificationState(makeEvent({ isFalseAlarm: true }), detectedMs)).toBe('done');
    expect(notificationState(makeEvent({ status: 'LOGGED_ONLY' }), detectedMs)).toBe('logged');
    expect(
      notificationState(makeEvent({ status: 'NOTIFIED', priority: 'P1' }), detectedMs + 1000),
    ).toBe('pending');
    // Past 8h TTL transitions non-P0 notification to done
    expect(
      notificationState(
        makeEvent({ status: 'NOTIFIED', priority: 'P1' }),
        detectedMs + 9 * 60 * 60 * 1000,
      ),
    ).toBe('done');
  });

  it('finds nextNotificationExpiry across active priority items only', () => {
    const p0Fire = makeEvent({
      id: 'soon',
      priority: 'P0',
      eventType: 'FIRE_SMOKE_DETECTED',
      detectedAt: '2026-10-27T10:00:00.000Z',
    });
    const p1Fall = makeEvent({
      id: 'later',
      priority: 'P1',
      eventType: 'FALL_DETECTED',
      detectedAt: '2026-10-27T10:00:00.000Z',
    });
    const done = makeEvent({ id: 'done', status: 'CLOSED' });

    expect(nextNotificationExpiry([done], detectedMs)).toBe(Infinity);
    expect(nextNotificationExpiry([p1Fall, p0Fire, done], detectedMs + 1000)).toBe(
      detectedMs + 3 * 60 * 60 * 1000,
    );
  });
});
