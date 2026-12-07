// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { closeEvent, confirmEvent, fetchEvents, subscribeEventsStream } from '@/lib/events-client';
import { generateSimulatedLiveEvent } from '@/lib/mock-events';
import type { UIEventItem } from '@/types';
import { calculateCounts, filterEvents, useEvents } from './useEvents';

vi.mock('@/lib/events-client', async (original) => ({
  ...(await original<typeof import('@/lib/events-client')>()),
  fetchEvents: vi.fn(),
  subscribeEventsStream: vi.fn(),
  confirmEvent: vi.fn(),
  closeEvent: vi.fn(),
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

it('refreshes the event list without showing a loading state when the shared stream resumes', async () => {
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
    value: true,
    configurable: true,
  });
  const stopStream = vi.fn();
  vi.mocked(subscribeEventsStream).mockReturnValue(stopStream);
  vi.mocked(fetchEvents).mockResolvedValue({ events: [], total: 0 });
  const host = document.createElement('div');
  const root = createRoot(host);
  function Events() {
    return useEvents().isLoading ? 'loading' : 'ready';
  }
  try {
    await act(async () => root.render(createElement(Events)));
    expect(fetchEvents).toHaveBeenCalledTimes(1);
    const { onResume } = vi.mocked(subscribeEventsStream).mock.lastCall![0];
    let complete!: (result: Awaited<ReturnType<typeof fetchEvents>>) => void;
    vi.mocked(fetchEvents).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    await act(async () => onResume?.());
    expect(fetchEvents).toHaveBeenCalledTimes(2);
    expect(host.textContent).toBe('ready');
    expect(subscribeEventsStream).toHaveBeenCalledTimes(1);
    await act(async () => complete({ events: [], total: 0 }));
  } finally {
    await act(async () => root.unmount());
  }
  expect(stopStream).toHaveBeenCalledOnce();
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

it('handles confirmOk, confirmHelp, closeEmergency, toggleFalseAlarm, pagination, INFO filter, and error reload', async () => {
  vi.useFakeTimers();
  const fetchList = vi.mocked(fetchEvents);
  const subscribe = vi.mocked(subscribeEventsStream);
  const confirmMock = vi.mocked(confirmEvent);
  const closeMock = vi.mocked(closeEvent);
  const items = Array.from({ length: 7 }, (_, i) => ({
    ...fire(i === 0 ? 'LOGGED_ONLY' : 'NOTIFIED'),
    id: `ev-${i}`,
    priority: (i === 0 ? 'P3' : 'P0') as UIEventItem['priority'],
  }));
  expect(filterEvents(items, 'INFO', 'ALL').map((e) => e.id)).toEqual(['ev-0']);

  fetchList
    .mockRejectedValueOnce(new Error('load fail'))
    .mockResolvedValue({ events: items, total: 7 });
  subscribe.mockReturnValue(vi.fn());

  const root = createRoot(document.createElement('div'));
  let state!: ReturnType<typeof useEvents>;
  function Events() {
    state = useEvents();
    return null;
  }

  try {
    await act(async () => root.render(createElement(Events)));
    expect(state.error).toContain('load fail');

    await act(async () => state.reload());
    expect(state.paginatedEvents).toHaveLength(5);

    act(() => {
      state.setPageSize(2);
      state.setCurrentPage(2);
    });
    expect(state.currentPage).toBe(2);
    expect(state.paginatedEvents).toHaveLength(2);

    act(() => {
      state.setActiveFilterTab('URGENT');
      state.setSelectedZone('phong-khach');
      state.resetFilters();
    });
    expect(state.activeFilterTab).toBe('ALL');

    // Actions succeed & mutate items
    confirmMock.mockResolvedValueOnce({} as never).mockResolvedValueOnce({} as never);
    closeMock.mockResolvedValueOnce({} as never);
    await act(async () => state.confirmOk('ev-1', 'ok'));
    expect(state.events.find((e) => e.id === 'ev-1')?.status).toBe('RESOLVED');

    await act(async () => state.confirmHelp('ev-2', 'help'));
    expect(state.events.find((e) => e.id === 'ev-2')?.status).toBe('ESCALATED');

    await act(async () => state.closeEmergency('ev-2', 'done'));
    expect(state.events.find((e) => e.id === 'ev-2')?.status).toBe('CLOSED');

    act(() => state.toggleFalseAlarm('ev-3'));
    expect(state.events.find((e) => e.id === 'ev-3')?.isFalseAlarm).toBe(true);

    // Failures call reload and rethrow
    confirmMock
      .mockRejectedValueOnce(new Error('ok err'))
      .mockRejectedValueOnce(new Error('help err'));
    closeMock.mockRejectedValueOnce(new Error('close err'));
    await expect(act(async () => state.confirmOk('ev-4'))).rejects.toThrow('ok err');
    await expect(act(async () => state.confirmHelp('ev-4'))).rejects.toThrow('help err');
    await expect(act(async () => state.closeEmergency('ev-4'))).rejects.toThrow('close err');
  } finally {
    await act(async () => root.unmount());
    vi.useRealTimers();
    fetchList.mockReset();
    subscribe.mockReset();
    confirmMock.mockReset();
    closeMock.mockReset();
  }
});
