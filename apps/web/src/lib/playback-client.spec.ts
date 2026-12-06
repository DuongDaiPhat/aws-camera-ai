import { beforeEach, describe, it, expect, vi } from 'vitest';
import {
  findRecordingAt,
  getPlaybackMetadata,
  getRecordingClip,
  getRecordingDay,
  listPlaybackCameras,
  localDateKey,
  recordingTime,
} from './playback-client';
import { apiFetch, apiFetchBlob } from './api-client';
import { queuePlayback } from './playback-queue';
import type { RecordingSegment } from '@/types';

vi.mock('./api-client', () => ({
  apiFetch: vi.fn(),
  apiFetchBlob: vi.fn(),
}));
vi.mock('./playback-queue', () => ({
  queuePlayback: vi.fn((work: () => Promise<unknown>) => work()),
}));
const segments: RecordingSegment[] = [
  {
    id: 'first',
    startAt: '2026-11-16T15:07:50.000Z',
    endAt: '2026-11-16T15:08:00.000Z',
    durationSeconds: 10,
    hasMotion: true,
  },
  {
    id: 'next',
    startAt: '2026-11-16T15:08:03.000Z',
    endAt: '2026-11-16T15:08:13.000Z',
    durationSeconds: 10,
    hasMotion: false,
  },
];
describe('Finding historical footage', () => {
  it('finds the camera-local time with an offset into the recording', () => {
    expect(findRecordingAt(segments, '22:07:55', 'Asia/Ho_Chi_Minh')).toEqual({
      segment: segments[0],
      seekSeconds: 5,
    });
  });
  it('keeps a gap empty instead of silently jumping ahead', () => {
    expect(findRecordingAt(segments, '22:08:01', 'Asia/Ho_Chi_Minh')).toBeNull();
  });
  it('does not treat an exclusive end as recorded', () => {
    expect(findRecordingAt(segments, '22:08:00', 'Asia/Ho_Chi_Minh')).toBeNull();
  });
  it('keeps the chosen calendar date independent of UTC conversion', () => {
    expect(localDateKey(new Date(2026, 10, 16, 0))).toBe('2026-11-16');
  });

  describe('API helpers and time formatting', () => {
    beforeEach(() => {
      vi.clearAllMocks();
    });

    it('calls playback API endpoints for cameras, recording day, clip blob, and metadata', async () => {
      const controller = new AbortController();
      vi.mocked(apiFetch).mockResolvedValueOnce({ data: [] });
      await listPlaybackCameras(controller.signal);
      expect(apiFetch).toHaveBeenCalledWith('/playback/cameras', { signal: controller.signal });

      vi.mocked(apiFetch).mockResolvedValueOnce({ cameraId: 'c1', segments: [] });
      await getRecordingDay('c1', '2026-11-16', controller.signal);
      expect(apiFetch).toHaveBeenCalledWith('/playback/cameras/c1/recordings?date=2026-11-16', {
        signal: controller.signal,
        cache: 'no-store',
      });

      const blob = new Blob(['mp4']);
      vi.mocked(apiFetchBlob).mockResolvedValueOnce(blob);
      await expect(getRecordingClip('c1', segments[0]!, controller.signal)).resolves.toBe(blob);
      expect(queuePlayback).toHaveBeenCalledWith(expect.any(Function), controller.signal);
      expect(apiFetchBlob).toHaveBeenCalledWith(
        expect.stringContaining('/playback/cameras/c1/clip?startAt='),
        { signal: controller.signal },
      );

      vi.mocked(apiFetch).mockResolvedValueOnce({ toleranceMs: 1000, frames: [] });
      await getPlaybackMetadata('c1', segments[0]!, controller.signal);
      expect(apiFetch).toHaveBeenCalledWith(
        expect.stringContaining('/playback/cameras/c1/metadata?startAt='),
        { signal: controller.signal },
      );
    });

    it('formats ISO timestamps in target timezone with 24h cycle', () => {
      expect(recordingTime('2026-11-16T15:07:50.000Z', 'Asia/Ho_Chi_Minh')).toBe('22:07:50');
    });
  });
});
