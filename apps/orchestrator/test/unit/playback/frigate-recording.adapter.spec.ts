import {
  NotFoundException,
  PayloadTooLargeException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { FrigateRecordingAdapter } from '../../../src/playback/frigate-recording.adapter';

function mockConfig(overrides: Record<string, unknown> = {}): ConfigService {
  return {
    get: jest.fn((key: string, fallback?: unknown) =>
      key in overrides ? overrides[key] : fallback,
    ),
  } as unknown as ConfigService;
}

describe('FrigateRecordingAdapter', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('caches receivingFrames stats for 2 seconds and reports true/false/missing slug', async () => {
    let now = 10_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ cameras: { cam_a: { camera_fps: 5 }, cam_b: { camera_fps: 0 } } }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({}),
      });
    global.fetch = fetchMock as unknown as typeof fetch;

    const adapter = new FrigateRecordingAdapter(
      mockConfig({ FRIGATE_URL: 'http://frigate:5000/' }),
    );
    await expect(adapter.receivingFrames('cam_a')).resolves.toBe(true);
    now = 11_000; // within 2000ms cache window
    await expect(adapter.receivingFrames('cam_b')).resolves.toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    now = 13_500; // expired cache -> re-fetch with missing cameras field
    await expect(adapter.receivingFrames('cam_a')).resolves.toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('maps 404, non-ok HTTP responses, and network errors cleanly', async () => {
    const adapter = new FrigateRecordingAdapter(mockConfig());

    global.fetch = jest.fn().mockResolvedValueOnce({ ok: false, status: 404 }) as typeof fetch;
    await expect(adapter.list('cam_a', 0, 10)).rejects.toThrow(NotFoundException);

    global.fetch = jest.fn().mockResolvedValueOnce({ ok: false, status: 502 }) as typeof fetch;
    await expect(adapter.list('cam_a', 0, 10)).rejects.toThrow(ServiceUnavailableException);

    global.fetch = jest
      .fn()
      .mockRejectedValueOnce(new Error('connect ECONNREFUSED')) as typeof fetch;
    await expect(adapter.list('cam_a', 0, 10)).rejects.toThrow(ServiceUnavailableException);
  });

  it('validates recording lists, sorts intervals ascending, and rejects corrupt responses', async () => {
    const adapter = new FrigateRecordingAdapter(mockConfig({ PLAYBACK_MAX_RECORDINGS: 2 }));

    global.fetch = jest.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => [
        { start_time: 200, end_time: 260, motion: 0 },
        { start_time: 100, end_time: 160, motion: 3 },
      ],
    }) as typeof fetch;
    await expect(adapter.list('cam a', 0, 300)).resolves.toEqual([
      { start: 100, end: 160, motion: true },
      { start: 200, end: 260, motion: false },
    ]);

    global.fetch = jest.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => {
        throw new Error('bad json');
      },
    }) as typeof fetch;
    await expect(adapter.list('cam', 0, 10)).rejects.toThrow(ServiceUnavailableException);

    // Non-array & exceeding limit
    global.fetch = jest.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ bad: true }),
    }) as typeof fetch;
    await expect(adapter.list('cam', 0, 10)).rejects.toThrow(ServiceUnavailableException);

    global.fetch = jest.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => [{}, {}, {}],
    }) as typeof fetch;
    await expect(adapter.list('cam', 0, 10)).rejects.toThrow(ServiceUnavailableException);

    // Invalid interval item branches (non-object & bad timestamps)
    for (const badItem of [
      null,
      { start_time: '100', end_time: 200 },
      { start_time: 100, end_time: '200' },
      { start_time: Number.NaN, end_time: 200 },
      { start_time: 100, end_time: Number.POSITIVE_INFINITY },
      { start_time: 200, end_time: 100 },
    ]) {
      global.fetch = jest.fn().mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => [badItem],
      }) as typeof fetch;
      await expect(adapter.list('cam', 0, 300)).rejects.toThrow(ServiceUnavailableException);
    }
  });

  it('streams MP4 / octet-stream clips and enforces content-type, byte limits, and non-empty body', async () => {
    const adapter = new FrigateRecordingAdapter(mockConfig({ PLAYBACK_MAX_CLIP_BYTES: 4 }));

    // Success multi-chunk stream
    const chunks = [Uint8Array.from([1, 2]), Uint8Array.from([3, 4])];
    let idx = 0;
    global.fetch = jest.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: {
        get: (h: string) =>
          h.toLowerCase() === 'content-type' ? 'video/mp4' : h === 'content-length' ? '4' : null,
      },
      body: {
        getReader: () => ({
          read: jest.fn(async () =>
            idx < chunks.length ? { done: false, value: chunks[idx++] } : { done: true },
          ),
          cancel: jest.fn(),
        }),
      },
    }) as typeof fetch;
    await expect(adapter.clip('cam', 100, 120)).resolves.toEqual(Buffer.from([1, 2, 3, 4]));

    // Unsupported content-type (missing header -> '')
    const badTypeCancel = jest.fn().mockResolvedValue(undefined);
    global.fetch = jest.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: { get: () => null },
      body: { cancel: badTypeCancel },
    }) as typeof fetch;
    await expect(adapter.clip('cam', 100, 120)).rejects.toThrow(ServiceUnavailableException);
    expect(badTypeCancel).toHaveBeenCalled();

    // Content-Length > max (application/octet-stream) without body.cancel optional call
    global.fetch = jest.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: {
        get: (h: string) => (h === 'content-type' ? 'application/octet-stream' : '10'),
      },
      body: null,
    }) as typeof fetch;
    await expect(adapter.clip('cam', 100, 120)).rejects.toThrow(PayloadTooLargeException);

    // Missing reader
    global.fetch = jest.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: { get: (h: string) => (h === 'content-type' ? 'video/mp4' : '2') },
      body: undefined,
    }) as typeof fetch;
    await expect(adapter.clip('cam', 100, 120)).rejects.toThrow(ServiceUnavailableException);

    // Stream exceeds max during read
    const streamCancel = jest.fn().mockResolvedValue(undefined);
    global.fetch = jest.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: { get: (h: string) => (h === 'content-type' ? 'video/mp4' : '2') },
      body: {
        getReader: () => ({
          read: jest
            .fn()
            .mockResolvedValueOnce({ done: false, value: Uint8Array.from([1, 2, 3, 4, 5]) }),
          cancel: streamCancel,
        }),
      },
    }) as typeof fetch;
    await expect(adapter.clip('cam', 100, 120)).rejects.toThrow(PayloadTooLargeException);
    expect(streamCancel).toHaveBeenCalled();

    // Reader throws mid-stream
    global.fetch = jest.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: { get: (h: string) => (h === 'content-type' ? 'video/mp4' : '2') },
      body: {
        getReader: () => ({
          read: jest.fn().mockRejectedValueOnce(new Error('stream aborted')),
          cancel: jest.fn(),
        }),
      },
    }) as typeof fetch;
    await expect(adapter.clip('cam', 100, 120)).rejects.toThrow(ServiceUnavailableException);

    // 0-byte empty body -> NotFoundException
    global.fetch = jest.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: { get: (h: string) => (h === 'content-type' ? 'video/mp4' : '0') },
      body: {
        getReader: () => ({
          read: jest.fn().mockResolvedValueOnce({ done: true }),
          cancel: jest.fn(),
        }),
      },
    }) as typeof fetch;
    await expect(adapter.clip('cam', 100, 120)).rejects.toThrow(NotFoundException);
  });
});
