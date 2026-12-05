// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeEach, describe, it, expect, vi } from 'vitest';
import type { RecordingSegment } from '@/types';
import { clearPlaybackCache, usePlaybackClip } from './usePlaybackArchive';
import { getRecordingClip } from '@/lib/playback-client';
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
});
