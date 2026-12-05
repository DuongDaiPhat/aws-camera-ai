// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  fetchCameraDebugStream,
  subscribeCameraDebugStream,
  type CameraDebugStream,
  type CameraDebugStreamHandlers,
} from '@/lib/cameras-client';
import { ApiError } from '@/lib/api-client';
import {
  clearCameraDebugStreams,
  COMPACT_STREAM_POLL_MS,
  DEBUG_STREAM_POLL_MS,
  SSE_RECOVERY_COOLDOWN_MS,
  subscribeCameraDebug,
} from '../live/use-camera-debug-stream';

vi.mock('@/lib/cameras-client', () => ({
  fetchCameraDebugStream: vi.fn(),
  subscribeCameraDebugStream: vi.fn(),
}));
vi.mock('@/lib/api-client', () => ({
  ApiError: class ApiError extends Error {
    constructor(
      message: string,
      public readonly status: number,
    ) {
      super(message);
    }
  },
  getAccessToken: vi.fn(() => 'valid-token'),
}));

const sampleFrame = (cameraId: string): CameraDebugStream =>
  ({
    cameraId,
    streamUrl: `/stream/${cameraId}?token=read`,
    detectionFrames: [],
    detections: [],
    activeZones: [],
  }) as unknown as CameraDebugStream;

describe('camera debug-stream SSE transport and visibility pause', () => {
  const disposers: Array<() => void> = [];
  const originalEventSource = window.EventSource;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    Object.defineProperty(window, 'EventSource', {
      configurable: true,
      writable: true,
      value: class MockEventSource {},
    });
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
  });

  afterEach(() => {
    disposers.splice(0).forEach((dispose) => dispose());
    clearCameraDebugStreams();
    Object.defineProperty(window, 'EventSource', {
      configurable: true,
      writable: true,
      value: originalEventSource,
    });
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    vi.useRealTimers();
  });

  it('uses SSE push with zero HTTP polling and switches cadence as consumers join/leave', () => {
    const closeFirst = vi.fn();
    const closeSecond = vi.fn();
    const closeThird = vi.fn();
    let activeHandlers: CameraDebugStreamHandlers | undefined;
    vi.mocked(subscribeCameraDebugStream)
      .mockImplementationOnce((_id, _ms, handlers) => {
        activeHandlers = handlers;
        return closeFirst;
      })
      .mockImplementationOnce((_id, _ms, handlers) => {
        activeHandlers = handlers;
        return closeSecond;
      })
      .mockImplementationOnce((_id, _ms, handlers) => {
        activeHandlers = handlers;
        return closeThird;
      });

    const compactListener = vi.fn();
    const stopCompact = subscribeCameraDebug('cam-1', compactListener, COMPACT_STREAM_POLL_MS);
    disposers.push(stopCompact);

    expect(subscribeCameraDebugStream).toHaveBeenCalledWith(
      'cam-1',
      COMPACT_STREAM_POLL_MS,
      expect.any(Object),
    );
    expect(fetchCameraDebugStream).not.toHaveBeenCalled();

    activeHandlers?.onFrame(sampleFrame('cam-1'));
    expect(compactListener.mock.lastCall?.[0].data?.cameraId).toBe('cam-1');

    // Full overlay consumer upgrades the shared SSE stream to 125ms cadence.
    const fullListener = vi.fn();
    const stopFull = subscribeCameraDebug('cam-1', fullListener, DEBUG_STREAM_POLL_MS);
    expect(closeFirst).toHaveBeenCalledOnce();
    expect(subscribeCameraDebugStream).toHaveBeenLastCalledWith(
      'cam-1',
      DEBUG_STREAM_POLL_MS,
      expect.any(Object),
    );

    // Leaving full overlay downgrades the SSE stream back to 5000ms cadence.
    stopFull();
    expect(closeSecond).toHaveBeenCalledOnce();
    expect(subscribeCameraDebugStream).toHaveBeenLastCalledWith(
      'cam-1',
      COMPACT_STREAM_POLL_MS,
      expect.any(Object),
    );
    expect(fetchCameraDebugStream).not.toHaveBeenCalled();

    stopCompact();
    expect(closeThird).toHaveBeenCalledOnce();
  });

  it('falls back to HTTP polling on SSE error and pauses when the tab is hidden', async () => {
    const closeSse = vi.fn();
    let sseHandlers: CameraDebugStreamHandlers | undefined;
    vi.mocked(subscribeCameraDebugStream).mockImplementation((_id, _ms, handlers) => {
      sseHandlers = handlers;
      return closeSse;
    });
    vi.mocked(fetchCameraDebugStream).mockResolvedValue(sampleFrame('cam-2'));

    const listener = vi.fn();
    disposers.push(subscribeCameraDebug('cam-2', listener, DEBUG_STREAM_POLL_MS));
    expect(subscribeCameraDebugStream).toHaveBeenCalledTimes(1);

    // SSE failure triggers immediate HTTP fallback so live video does not stall.
    sseHandlers?.onError?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(closeSse).toHaveBeenCalledOnce();
    expect(fetchCameraDebugStream).toHaveBeenCalledTimes(1);
    expect(listener.mock.lastCall?.[0].data?.cameraId).toBe('cam-2');

    // Hiding the document pauses all polling.
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fetchCameraDebugStream).toHaveBeenCalledTimes(1);

    // Showing the document again re-attempts SSE.
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(subscribeCameraDebugStream).toHaveBeenCalledTimes(2);
  });

  it('automatically recovers SSE after cooldown and stops HTTP fallback polling', async () => {
    const closeFirst = vi.fn();
    const closeSecond = vi.fn();
    let sseHandlers: CameraDebugStreamHandlers | undefined;
    vi.mocked(subscribeCameraDebugStream)
      .mockImplementationOnce((_id, _ms, handlers) => {
        sseHandlers = handlers;
        return closeFirst;
      })
      .mockImplementationOnce((_id, _ms, handlers) => {
        sseHandlers = handlers;
        return closeSecond;
      });
    vi.mocked(fetchCameraDebugStream).mockResolvedValue(sampleFrame('cam-recover'));

    const listener = vi.fn();
    const stop = subscribeCameraDebug('cam-recover', listener, COMPACT_STREAM_POLL_MS);
    disposers.push(stop);
    expect(subscribeCameraDebugStream).toHaveBeenCalledTimes(1);

    // SSE error falls back to HTTP polling.
    sseHandlers?.onError?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchCameraDebugStream).toHaveBeenCalledTimes(1);

    // After cooldown expires while tab stays visible, SSE upgrades back and stops polling.
    await vi.advanceTimersByTimeAsync(SSE_RECOVERY_COOLDOWN_MS);
    expect(subscribeCameraDebugStream).toHaveBeenCalledTimes(2);
    const pollCallsAfterRecovery = vi.mocked(fetchCameraDebugStream).mock.calls.length;

    await vi.advanceTimersByTimeAsync(COMPACT_STREAM_POLL_MS * 3);
    expect(fetchCameraDebugStream).toHaveBeenCalledTimes(pollCallsAfterRecovery);

    stop();
    expect(closeSecond).toHaveBeenCalledOnce();
  });

  it('does not retry SSE after cooldown when HTTP fallback receives 401/403', async () => {
    let sseHandlers: CameraDebugStreamHandlers | undefined;
    vi.mocked(subscribeCameraDebugStream).mockImplementation((_id, _ms, handlers) => {
      sseHandlers = handlers;
      return vi.fn();
    });
    vi.mocked(fetchCameraDebugStream).mockRejectedValue(
      new (ApiError as unknown as new (message: string, status: number) => Error)(
        'Unauthorized',
        401,
      ),
    );

    const listener = vi.fn();
    disposers.push(subscribeCameraDebug('cam-denied', listener, COMPACT_STREAM_POLL_MS));
    expect(subscribeCameraDebugStream).toHaveBeenCalledTimes(1);

    sseHandlers?.onError?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(listener.mock.lastCall?.[0]).toEqual({ data: null, error: true });

    // Cooldown must NOT re-trigger SSE while session is denied.
    await vi.advanceTimersByTimeAsync(SSE_RECOVERY_COOLDOWN_MS + 1000);
    expect(subscribeCameraDebugStream).toHaveBeenCalledTimes(1);
  });

  it('cleans up pending SSE recovery timer on unmount and clearCameraDebugStreams', async () => {
    let sseHandlers: CameraDebugStreamHandlers | undefined;
    vi.mocked(subscribeCameraDebugStream).mockImplementation((_id, _ms, handlers) => {
      sseHandlers = handlers;
      return vi.fn();
    });
    vi.mocked(fetchCameraDebugStream).mockResolvedValue(sampleFrame('cam-cleanup'));

    const stop = subscribeCameraDebug('cam-cleanup', vi.fn(), COMPACT_STREAM_POLL_MS);
    sseHandlers?.onError?.();
    await vi.advanceTimersByTimeAsync(0);

    stop();
    await vi.advanceTimersByTimeAsync(SSE_RECOVERY_COOLDOWN_MS + 1000);
    expect(subscribeCameraDebugStream).toHaveBeenCalledTimes(1);
  });
});
