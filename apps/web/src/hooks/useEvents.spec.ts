// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { fetchEvents, subscribeEventsStream } from '@/lib/events-client';
import { generateSimulatedLiveEvent } from '@/lib/mock-events';
import type { UIEventItem } from '@/types';
import { calculateCounts, filterEvents, useEvents } from './useEvents';

vi.mock('@/lib/events-client', async (original) => ({
  ...(await original<typeof import('@/lib/events-client')>()),
  fetchEvents: vi.fn(),
  subscribeEventsStream: vi.fn(),
}));

function fire(status: UIEventItem['status'], cameraName = 'Bep'): UIEventItem {
  const template = generateSimulatedLiveEvent();
  return {
    ...template,
    detectedAt: '2026-10-27T09:06:43Z',
    eventType: 'FIRE_SMOKE_DETECTED',
    priority: 'P0',
    status,
    zone: null,
    camera: { ...template.camera, id: 'camera', name: cameraName },
  };
}

describe('fire event status and room filters', () => {
  it('removes a resolved or closed P0 event from the pending tab', () => {
    const events = [fire('ESCALATED'), fire('RESOLVED'), fire('CLOSED')];
    expect(calculateCounts(events)).toEqual({ all: 3, urgent: 1, safe: 2, info: 0 });
    expect(filterEvents(events, 'URGENT', 'ALL').map((event) => event.status)).toEqual([
      'ESCALATED',
    ]);
    expect(filterEvents(events, 'SAFE', 'ALL').map((event) => event.status)).toEqual([
      'RESOLVED',
      'CLOSED',
    ]);
  });
  it('matches the existing ASCII kitchen and living-room names', () => {
    const events = [fire('NOTIFIED', 'Bep'), fire('NOTIFIED', 'Phong khach')];
    expect(filterEvents(events, 'ALL', 'bep').map((event) => event.camera?.name)).toEqual(['Bep']);
    expect(filterEvents(events, 'ALL', 'phong-khach').map((event) => event.camera?.name)).toEqual([
      'Phong khach',
    ]);
  });
});

it('filters actual zone IDs even when two cameras have the same room name', () => {
  const first = { ...fire('NOTIFIED'), id: 'first', zone: { id: 'zone-one', name: 'Phòng khách' } };
  const second = {
    ...fire('NOTIFIED'),
    id: 'second',
    zone: { id: 'zone-two', name: 'Phòng khách' },
  };
  const unassigned = { ...fire('NOTIFIED'), id: 'unassigned' };
  expect(
    filterEvents([first, second, unassigned], 'ALL', 'zone:zone-two').map((event) => event.id),
  ).toEqual(['second']);
  expect(filterEvents([first, second], 'ALL', 'zone:missing')).toEqual([]);
});

it('refreshes the event list and replaces the stream when the app returns to the foreground', async () => {
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
    value: true,
    configurable: true,
  });
  const visible = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  const stopStream = vi.fn();
  vi.mocked(subscribeEventsStream).mockReturnValue(stopStream);
  vi.mocked(fetchEvents).mockResolvedValue({ events: [], total: 0 });
  const root = createRoot(document.createElement('div'));
  function Events() {
    useEvents();
    return null;
  }
  try {
    await act(async () => root.render(createElement(Events)));
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    expect(fetchEvents).toHaveBeenCalledTimes(1);
    expect(subscribeEventsStream).toHaveBeenCalledTimes(1);
    visible.mockReturnValue('visible');
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    expect(fetchEvents).toHaveBeenCalledTimes(2);
    expect(subscribeEventsStream).toHaveBeenCalledTimes(2);
    expect(stopStream).toHaveBeenCalledTimes(1);
    await act(async () => window.dispatchEvent(new Event('online')));
    expect(fetchEvents).toHaveBeenCalledTimes(3);
    expect(subscribeEventsStream).toHaveBeenCalledTimes(3);
  } finally {
    await act(async () => root.unmount());
    visible.mockRestore();
  }
  expect(stopStream).toHaveBeenCalledTimes(3);
});

it('shows new live events and replaces updated events in place without another notice', async () => {
  vi.useFakeTimers();
  const fetchList = vi.mocked(fetchEvents);
  const subscribe = vi.mocked(subscribeEventsStream);
  const first = { ...fire('NOTIFIED'), id: 'first' };
  const incoming = { ...fire('ESCALATED'), id: 'incoming' };
  fetchList.mockResolvedValue({ events: [first], total: 1 });
  subscribe.mockReturnValue(vi.fn());
  const root = createRoot(document.createElement('div'));
  let state!: ReturnType<typeof useEvents>;
  function Events() {
    state = useEvents();
    return null;
  }
  try {
    await act(async () => root.render(createElement(Events)));
    const callbacks = subscribe.mock.lastCall![0];
    await act(async () => callbacks.onCreated?.(incoming));
    expect(state.events).toEqual([incoming, first]);
    expect(state.liveNoticeText).toBe(`⚡ ${incoming.aiTag} · Bep`);
    const updated = { ...first, status: 'RESOLVED' as const };
    await act(async () => callbacks.onUpdated?.(updated));
    expect(state.events).toEqual([incoming, updated]);
    expect(state.liveNoticeText).toBe(`⚡ ${incoming.aiTag} · Bep`);
    expect(state.streamVersion).toBe(2);
    await act(async () => vi.advanceTimersByTime(4_000));
    expect(state.liveNoticeText).toBeNull();
  } finally {
    await act(async () => root.unmount());
    vi.useRealTimers();
    fetchList.mockReset();
    subscribe.mockReset();
  }
});
