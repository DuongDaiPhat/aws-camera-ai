// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlaybackMetadata, RecordingSegment } from '@/types';
import { apiFetch } from '@/lib/api-client';
import { usePlaybackMetadata } from './usePlaybackMetadata';

vi.mock('@/lib/api-client', () => ({
  apiFetch: vi.fn(),
}));

const segA: RecordingSegment = {
  id: 'seg-a',
  startAt: '2026-11-18T01:00:00Z',
  endAt: '2026-11-18T01:01:00Z',
  durationSeconds: 60,
  hasMotion: true,
};

const segB: RecordingSegment = {
  id: 'seg-b',
  startAt: '2026-11-18T02:00:00Z',
  endAt: '2026-11-18T02:01:00Z',
  durationSeconds: 60,
  hasMotion: false,
};

describe('usePlaybackMetadata', () => {
  let host: HTMLDivElement;
  let root: Root;
  let latest: ReturnType<typeof usePlaybackMetadata>;

  function Harness({ cameraId, segment }: { cameraId: string; segment: RecordingSegment | null }) {
    latest = usePlaybackMetadata(cameraId, segment);
    return null;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
  });

  it('returns empty metadata without fetching when segment is null', async () => {
    await act(async () => {
      root.render(<Harness cameraId="cam-1" segment={null} />);
    });

    expect(apiFetch).not.toHaveBeenCalled();
    expect(latest.metadata).toBeNull();
    expect(latest.error).toBe('');
  });

  it('fetches metadata for a segment and exposes Error and fallback errors', async () => {
    const sampleMeta: PlaybackMetadata = {
      toleranceMs: 1500,
      frames: [],
      events: [],
    };
    vi.mocked(apiFetch).mockResolvedValueOnce(sampleMeta);

    await act(async () => {
      root.render(<Harness cameraId="cam-1" segment={segA} />);
    });

    expect(apiFetch).toHaveBeenCalledWith(
      '/playback/cameras/cam-1/metadata?startAt=2026-11-18T01%3A00%3A00Z&endAt=2026-11-18T01%3A01%3A00Z',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(latest.metadata).toEqual(sampleMeta);
    expect(latest.error).toBe('');

    vi.mocked(apiFetch).mockRejectedValueOnce(new Error('Metadata failed'));
    await act(async () => {
      root.render(<Harness cameraId="cam-1" segment={segB} />);
    });
    expect(latest.error).toBe('Metadata failed');
    expect(latest.metadata).toBeNull();

    vi.mocked(apiFetch).mockRejectedValueOnce('unknown');
    await act(async () => {
      root.render(<Harness cameraId="cam-2" segment={segB} />);
    });
    expect(latest.error).toBe('Chưa tải được dữ liệu nhận diện.');
  });

  it('ignores stale responses when segment changes before fetch resolves', async () => {
    let resolveStale!: (v: PlaybackMetadata) => void;
    let firstSignal: AbortSignal | undefined;
    vi.mocked(apiFetch)
      .mockImplementationOnce((_url, init) => {
        firstSignal = init?.signal as AbortSignal;
        return new Promise((resolve) => {
          resolveStale = resolve;
        });
      })
      .mockResolvedValueOnce({ toleranceMs: 500, frames: [], events: [] });

    await act(async () => {
      root.render(<Harness cameraId="cam-1" segment={segA} />);
    });
    await act(async () => {
      root.render(<Harness cameraId="cam-1" segment={segB} />);
    });
    expect(firstSignal?.aborted).toBe(true);
    await act(async () => {
      resolveStale({ toleranceMs: 9999, frames: [], events: [] });
    });
    expect(latest.metadata).toEqual({ toleranceMs: 500, frames: [], events: [] });
  });
});
