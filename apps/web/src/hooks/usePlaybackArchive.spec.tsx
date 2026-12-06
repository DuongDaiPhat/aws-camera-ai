// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeEach, describe, it, expect, vi } from 'vitest';
import type { RecordingSegment } from '@/types';
import {
  clearPlaybackCache,
  usePlaybackArchive,
  usePlaybackCameras,
  usePlaybackClip,
} from './usePlaybackArchive';
import { getRecordingClip, getRecordingDay, listPlaybackCameras } from '@/lib/playback-client';
vi.mock('@/lib/playback-client', () => ({
  getRecordingClip: vi.fn(),
  listPlaybackCameras: vi.fn(),
  getRecordingDay: vi.fn(),
}));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const segment = (id: string): RecordingSegment => ({
  id,
  startAt: '2026-11-16T15:00:00Z',
  endAt: '2026-11-16T15:00:10Z',
  durationSeconds: 10,
  hasMotion: false,
});
describe('Playback clip switching', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:current'), revokeObjectURL: vi.fn() });
    clearPlaybackCache();
    vi.mocked(URL.revokeObjectURL).mockClear();
  });
  it('ignores a late clip response after the user switches intervals', async () => {
    let resolveFirst: (blob: Blob) => void = () => {};
    let firstSignal: AbortSignal | undefined;
    vi.mocked(getRecordingClip)
      .mockImplementationOnce((_id, _segment, signal) => {
        firstSignal = signal;
        return new Promise((resolve) => {
          resolveFirst = resolve;
        });
      })
      .mockResolvedValueOnce(new Blob(['new'], { type: 'video/mp4' }));
    function Harness({ current }: { current: RecordingSegment }) {
      const clip = usePlaybackClip('camera', current);
      return <output>{clip.url}</output>;
    }
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => root.render(<Harness current={segment('a')} />));
    await act(async () => root.render(<Harness current={segment('b')} />));
    expect(firstSignal?.aborted).toBe(true);
    expect(host.textContent).toBe('blob:current');
    await act(async () => resolveFirst(new Blob(['stale'])));
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
    await act(async () => root.unmount());
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:current');
    host.remove();
  });

  it('reuses cached clip blob URL across remounts and revokes on logout cleanup', async () => {
    vi.mocked(getRecordingClip).mockResolvedValue(new Blob(['clip-data'], { type: 'video/mp4' }));
    function CachedHarness({ current }: { current: RecordingSegment }) {
      const clip = usePlaybackClip('camera', current, { keepCached: true });
      return <output>{clip.url}</output>;
    }

    const host = document.createElement('div');
    document.body.appendChild(host);
    const firstRoot = createRoot(host);
    await act(async () => firstRoot.render(<CachedHarness current={segment('seg-1')} />));
    expect(getRecordingClip).toHaveBeenCalledTimes(1);
    expect(host.textContent).toBe('blob:current');

    await act(async () => firstRoot.unmount());
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();

    const secondRoot = createRoot(host);
    await act(async () => secondRoot.render(<CachedHarness current={segment('seg-1')} />));
    expect(getRecordingClip).toHaveBeenCalledTimes(1);
    expect(host.textContent).toBe('blob:current');

    await act(async () => secondRoot.unmount());
    clearPlaybackCache();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:current');
    host.remove();
  });

  it('evicts the oldest cached clip URL when exceeding the bounded LRU capacity', async () => {
    let counter = 0;
    Object.assign(URL, {
      createObjectURL: vi.fn(() => `blob:clip-${++counter}`),
      revokeObjectURL: vi.fn(),
    });
    vi.mocked(getRecordingClip).mockResolvedValue(new Blob(['video'], { type: 'video/mp4' }));

    function CachedHarness({ current }: { current: RecordingSegment }) {
      const clip = usePlaybackClip('camera', current, { keepCached: true });
      return <output>{clip.url}</output>;
    }

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    for (let i = 1; i <= 7; i += 1) {
      await act(async () => root.render(<CachedHarness current={segment(`seg-${i}`)} />));
    }

    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:clip-1');
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);

    await act(async () => root.unmount());
    clearPlaybackCache();
    host.remove();
  });

  it('evicts cached clip on retry and expires stale cache entries past TTL', async () => {
    vi.useFakeTimers();
    let seq = 0;
    Object.assign(URL, {
      createObjectURL: vi.fn(() => `blob:ver-${++seq}`),
      revokeObjectURL: vi.fn(),
    });
    vi.mocked(getRecordingClip).mockResolvedValue(new Blob(['v'], { type: 'video/mp4' }));

    let latestClip!: ReturnType<typeof usePlaybackClip>;
    function RetryHarness({ current }: { current: RecordingSegment }) {
      latestClip = usePlaybackClip('camera', current, { keepCached: true });
      return <output>{latestClip.url}</output>;
    }

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(<RetryHarness current={segment('seg-retry')} />));
      expect(host.textContent).toBe('blob:ver-1');

      await act(async () => latestClip.retry());
      expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:ver-1');
      expect(host.textContent).toBe('blob:ver-2');

      // Advance past 5-minute TTL and remount: expired entry is revoked and re-fetched.
      await act(async () => root.unmount());
      vi.advanceTimersByTime(5 * 60 * 1000 + 1);
      const nextRoot = createRoot(host);
      await act(async () => nextRoot.render(<RetryHarness current={segment('seg-retry')} />));
      expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:ver-2');
      expect(host.textContent).toBe('blob:ver-3');
      await act(async () => nextRoot.unmount());
    } finally {
      clearPlaybackCache();
      host.remove();
      vi.useRealTimers();
    }
  });

  it('preserves cached URL when switching to another cached segment after retrying a different segment', async () => {
    let seq = 0;
    Object.assign(URL, {
      createObjectURL: vi.fn(() => `blob:seg-${++seq}`),
      revokeObjectURL: vi.fn(),
    });
    vi.mocked(getRecordingClip).mockResolvedValue(new Blob(['v'], { type: 'video/mp4' }));

    let latestClip!: ReturnType<typeof usePlaybackClip>;
    function SwitchHarness({ current }: { current: RecordingSegment }) {
      latestClip = usePlaybackClip('camera', current, { keepCached: true });
      return <output>{latestClip.url}</output>;
    }

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      // Load seg-2 into cache first, then load seg-1.
      await act(async () => root.render(<SwitchHarness current={segment('seg-2')} />));
      expect(host.textContent).toBe('blob:seg-1');
      await act(async () => root.render(<SwitchHarness current={segment('seg-1')} />));
      expect(host.textContent).toBe('blob:seg-2');
      expect(getRecordingClip).toHaveBeenCalledTimes(2);

      // Retry seg-1 (evicts and refetches seg-1 only).
      await act(async () => latestClip.retry());
      expect(getRecordingClip).toHaveBeenCalledTimes(3);
      expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:seg-2');
      expect(host.textContent).toBe('blob:seg-3');

      // Switching back to seg-2 must reuse its cached blob URL without refetch or revoke.
      await act(async () => root.render(<SwitchHarness current={segment('seg-2')} />));
      expect(getRecordingClip).toHaveBeenCalledTimes(3);
      expect(URL.revokeObjectURL).not.toHaveBeenCalledWith('blob:seg-1');
      expect(host.textContent).toBe('blob:seg-1');

      await act(async () => root.unmount());
    } finally {
      clearPlaybackCache();
      host.remove();
    }
  });

  it('caches playback cameras across remounts and refreshes when revision increases', async () => {
    vi.mocked(listPlaybackCameras).mockResolvedValue({
      data: [
        {
          id: 'cam-1',
          name: 'Camera 1',
          timeZone: 'Asia/Ho_Chi_Minh',
          isEnabled: true,
          recordingEnabled: true,
          retentionDays: 7,
        },
      ],
    });

    function CameraHarness({ revision }: { revision: number }) {
      const state = usePlaybackCameras(revision);
      return (
        <output>
          {state.camerasLoading ? 'loading' : `${state.cameraId}:${state.cameras.length}`}
        </output>
      );
    }

    const host = document.createElement('div');
    document.body.appendChild(host);
    const firstRoot = createRoot(host);
    await act(async () => firstRoot.render(<CameraHarness revision={0} />));
    expect(host.textContent).toBe('cam-1:1');
    expect(listPlaybackCameras).toHaveBeenCalledTimes(1);
    await act(async () => firstRoot.unmount());

    // Remount within 30s TTL hits warm cache with 0 extra fetches.
    const secondRoot = createRoot(host);
    await act(async () => secondRoot.render(<CameraHarness revision={0} />));
    expect(host.textContent).toBe('cam-1:1');
    expect(listPlaybackCameras).toHaveBeenCalledTimes(1);

    // Explicit revision bump refreshes from server.
    await act(async () => secondRoot.render(<CameraHarness revision={1} />));
    expect(listPlaybackCameras).toHaveBeenCalledTimes(2);
    await act(async () => secondRoot.unmount());
    clearPlaybackCache();
    host.remove();
  });

  it('usePlaybackArchive handles empty cameras, load errors, successful day load, retry, and null segment', async () => {
    vi.mocked(listPlaybackCameras).mockRejectedValueOnce(new Error('Cameras boom'));

    let archiveState!: ReturnType<typeof usePlaybackArchive>;
    function ArchiveHarness({ date }: { date: string }) {
      archiveState = usePlaybackArchive(date);
      return null;
    }

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => root.render(<ArchiveHarness date="2026-11-18" />));
    expect(archiveState.error).toBe('Cameras boom');
    expect(archiveState.day).toBeNull();
    expect(archiveState.loading).toBe(false);

    // Retry with empty camera list -> day stays null, no getRecordingDay call
    vi.mocked(listPlaybackCameras).mockResolvedValueOnce({ data: [] });
    await act(async () => archiveState.retry());
    expect(archiveState.cameras).toEqual([]);
    expect(getRecordingDay).not.toHaveBeenCalled();

    // Retry with non-Error failure
    vi.mocked(listPlaybackCameras).mockRejectedValueOnce('raw');
    await act(async () => archiveState.retry());
    expect(archiveState.error).toBe('Không thể tải bản ghi. Vui lòng thử lại.');

    // Now return camera and fail getRecordingDay, then succeed on retry
    clearPlaybackCache();
    vi.mocked(listPlaybackCameras).mockResolvedValue({
      data: [
        {
          id: 'cam-1',
          name: 'Cam 1',
          timeZone: 'UTC',
          isEnabled: true,
          recordingEnabled: true,
          retentionDays: 7,
        },
      ],
    });
    vi.mocked(getRecordingDay).mockRejectedValueOnce(new Error('Day error'));
    await act(async () => archiveState.retry());
    expect(archiveState.error).toBe('Day error');

    vi.mocked(getRecordingDay).mockResolvedValueOnce({
      cameraId: 'cam-1',
      date: '2026-11-18',
      timeZone: 'UTC',
      dayStartAt: '2026-11-18T00:00:00Z',
      dayEndAt: '2026-11-19T00:00:00Z',
      recordingEnabled: true,
      retentionDays: 7,
      isFutureDate: false,
      segments: [],
    });
    await act(async () => archiveState.retry());
    expect(archiveState.day?.cameraId).toBe('cam-1');
    expect(archiveState.error).toBe('');

    // Also exercise usePlaybackClip with segment=null and rejection
    let clipState!: ReturnType<typeof usePlaybackClip>;
    function ClipNullHarness({ seg }: { seg: RecordingSegment | null }) {
      clipState = usePlaybackClip('cam-1', seg);
      return null;
    }
    vi.mocked(getRecordingClip).mockRejectedValueOnce(new Error('Clip broken'));
    await act(async () => root.render(<ClipNullHarness seg={null} />));
    expect(clipState.url).toBe('');
    expect(clipState.loading).toBe(false);

    await act(async () => root.render(<ClipNullHarness seg={segment('bad')} />));
    expect(clipState.error).toBe('Clip broken');

    await act(async () => root.unmount());
    clearPlaybackCache();
    host.remove();
  });
});
