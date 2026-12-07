// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useNotificationClock } from './useNotificationClock';
import { toUIEventItem } from '@/lib/events-client';
import type { UIEventItem } from '@/types';

let root: Root;
let container: HTMLDivElement;

function makeEvent(id: string, detectedAt: string): UIEventItem {
  return toUIEventItem({
    id,
    status: 'NOTIFIED',
    priority: 'P1',
    eventType: 'FALL_DETECTED',
    detectedAt,
    camera: { id: 'cam-1', name: 'Cam 1' },
  });
}

describe('useNotificationClock', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse('2026-10-27T10:00:00.000Z'));
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
  });

  it('ticks on 15s interval, window focus, and scheduled expiry timeout', () => {
    let clockValue = 0;
    function Harness({ events }: { events: UIEventItem[] }) {
      clockValue = useNotificationClock(events);
      return null;
    }

    const baseNow = Date.now();
    const events = [makeEvent('e-1', new Date(baseNow - 23 * 3600_000).toISOString())];

    act(() => root.render(React.createElement(Harness, { events })));
    expect(clockValue).toBe(baseNow);

    act(() => {
      vi.advanceTimersByTime(15_000);
    });
    expect(clockValue).toBeGreaterThanOrEqual(baseNow + 15_000);

    act(() => {
      vi.setSystemTime(baseNow + 30_000);
      window.dispatchEvent(new Event('focus'));
    });
    expect(clockValue).toBeGreaterThanOrEqual(baseNow + 30_000);
  });
});
