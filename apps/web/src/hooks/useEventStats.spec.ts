// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useEventStats } from './useEventStats';
import { fetchEventStats } from '@/lib/events-client';
import type { EventStats } from '@/types';

vi.mock('@/lib/events-client', () => ({
  fetchEventStats: vi.fn(),
}));

let root: Root;
let container: HTMLDivElement;

function makeStats(totalEvents = 12): EventStats {
  return {
    totalEvents,
    unreadEvents: 3,
    urgentEvents: 2,
    resolvedEvents: 7,
    falseAlarmEvents: 1,
    windowHours: 24,
  } as unknown as EventStats;
}

describe('useEventStats', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('fetches stats on mount, refreshes on interval & refreshToken, and allows manual reload', async () => {
    const fetchMock = vi.mocked(fetchEventStats);
    fetchMock
      .mockResolvedValueOnce(makeStats(10))
      .mockResolvedValueOnce(makeStats(15))
      .mockResolvedValueOnce(makeStats(20))
      .mockResolvedValueOnce(makeStats(25));

    const stateBox: { current: ReturnType<typeof useEventStats> | null } = { current: null };
    function Harness({ token }: { token: number }) {
      stateBox.current = useEventStats(token);
      return null;
    }

    await act(async () => {
      root.render(React.createElement(Harness, { token: 0 }));
      await Promise.resolve();
    });

    expect(stateBox.current?.stats?.totalEvents).toBe(10);
    expect(stateBox.current?.isLoading).toBe(false);
    expect(stateBox.current?.error).toBeNull();

    // 60s poll interval reloads stats
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(stateBox.current?.stats?.totalEvents).toBe(15);

    // Changing refreshToken triggers another fetch
    await act(async () => {
      root.render(React.createElement(Harness, { token: 1 }));
      await Promise.resolve();
    });
    expect(stateBox.current?.stats?.totalEvents).toBe(20);

    // Explicit reload triggers fetch
    await act(async () => {
      stateBox.current?.reload();
      await Promise.resolve();
    });
    expect(stateBox.current?.stats?.totalEvents).toBe(25);
  });

  it('captures Error messages and generic error fallback when fetchEventStats rejects', async () => {
    const fetchMock = vi.mocked(fetchEventStats);
    fetchMock
      .mockRejectedValueOnce(new Error('network down'))
      .mockRejectedValueOnce('unknown string error');

    const stateBox: { current: ReturnType<typeof useEventStats> | null } = { current: null };
    function Harness({ token }: { token: number }) {
      stateBox.current = useEventStats(token);
      return null;
    }

    await act(async () => {
      root.render(React.createElement(Harness, { token: 1 }));
      await Promise.resolve();
    });
    expect(stateBox.current?.error).toBe('network down');
    expect(stateBox.current?.isLoading).toBe(false);

    await act(async () => {
      root.render(React.createElement(Harness, { token: 2 }));
      await Promise.resolve();
    });
    expect(stateBox.current?.error).toBe('Không tải được số liệu tổng hợp.');
  });
});
