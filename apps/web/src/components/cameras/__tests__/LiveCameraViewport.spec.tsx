// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Camera } from '@/types';

const mockDebugStream = vi.fn();
const mockWebcamSession = vi.fn();
const mockLivePeople = vi.fn();

vi.mock('../live/use-camera-debug-stream', () => ({
  COMPACT_STREAM_POLL_MS: 2000,
  useCameraDebugStream: (...args: unknown[]) => mockDebugStream(...args),
}));

vi.mock('../live/use-live-person-detections', () => ({
  useLivePersonDetections: (...args: unknown[]) => mockLivePeople(...args),
}));

vi.mock('../source/webcam-session-manager', () => ({
  useWebcamSession: (...args: unknown[]) => mockWebcamSession(...args),
}));

vi.mock('../CameraStreamViewport', () => ({
  CameraStreamViewport: ({
    cameraId,
    streamUrl,
    suspended,
    poster,
    children,
  }: {
    cameraId: string;
    streamUrl: string;
    suspended?: boolean;
    poster?: string;
    children?: (overlayHeight: number) => React.ReactNode;
  }) => (
    <div
      data-testid="mock-stream-viewport"
      data-camera-id={cameraId}
      data-stream-url={streamUrl}
      data-suspended={String(Boolean(suspended))}
      data-poster={poster ?? ''}
    >
      {typeof children === 'function' ? children(540) : children}
    </div>
  ),
}));

vi.mock('../CameraAnnotations', () => ({
  CameraAnnotations: ({
    cameraId,
    clockOffsetMs,
    height,
  }: {
    cameraId: string;
    clockOffsetMs?: number;
    height: number;
  }) => (
    <div
      data-testid="mock-annotations"
      data-camera-id={cameraId}
      data-clock={String(clockOffsetMs ?? '')}
      data-height={String(height)}
    />
  ),
}));

import { LiveCameraViewport } from '../LiveCameraViewport';

function makeCamera(overrides: Partial<Camera> = {}): Camera {
  return {
    id: 'cam-1',
    deviceId: 'dev-1',
    name: 'Phòng khách',
    slug: 'cam_living_room',
    rtspUrl: 'rtsp://10.0.0.10:554/stream',
    detectWidth: 1280,
    detectHeight: 720,
    fps: 5,
    timezone: 'Asia/Ho_Chi_Minh',
    isEnabled: true,
    detectionEnabled: true,
    retentionDays: 7,
    sourceType: 'RTSP',
    runtimeStatus: 'ONLINE',
    source: {
      type: 'RTSP',
      displayName: 'rtsp://10.0.0.10:554/stream',
      isPublishing: false,
      lastError: null,
      requiresBrowserPublisher: false,
    },
    frigateSync: {
      status: 'SYNCED',
      configVersion: 1,
      appliedVersion: 1,
      errorCode: null,
      errorMessage: null,
    },
    frigateSettings: {
      detectWidth: 1280,
      detectHeight: 720,
      detectFps: 5,
      minInitializedFrames: 5,
      maxDisappearedFrames: 25,
      personMinScore: 0.5,
      personThreshold: 0.7,
      personMinArea: 1500,
      snapshotsEnabled: true,
      snapshotBoundingBox: true,
      recordingEnabled: true,
      detectionRetentionDays: 7,
    },
    debugCapabilities: {
      personBoundary: true,
      zoneBoundary: true,
    },
    configVersion: 1,
    syncStatus: 'SYNCED',
    zoneCount: 1,
    createdAt: '2026-03-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('LiveCameraViewport', () => {
  const originalIO = globalThis.IntersectionObserver;

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalIO === undefined) {
      delete (globalThis as { IntersectionObserver?: typeof IntersectionObserver })
        .IntersectionObserver;
    } else {
      globalThis.IntersectionObserver = originalIO;
    }
  });

  it('renders live stream viewport with annotations when ONLINE, active, and streamUrl is ready', async () => {
    Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
      value: true,
      configurable: true,
    });
    delete (globalThis as { IntersectionObserver?: typeof IntersectionObserver })
      .IntersectionObserver;

    mockWebcamSession.mockReturnValue({ isPublishing: false });
    mockDebugStream.mockReturnValue({
      data: {
        streamUrl: 'https://media.example.test/cam_living_room/whep',
        snapshotUrl: 'https://media.example.test/snap.jpg',
      },
      error: false,
      clockOffsetMs: 250,
    });
    mockLivePeople.mockReturnValue([
      { id: 'p1', x: 0.1, y: 0.2, width: 0.2, height: 0.4, confidence: 0.9 },
    ]);

    const host = document.createElement('div');
    const root = createRoot(host);
    const onStatusChange = vi.fn();

    try {
      await act(async () =>
        root.render(
          <LiveCameraViewport camera={makeCamera()} eager onStatusChange={onStatusChange} />,
        ),
      );

      const vp = host.querySelector('[data-testid="mock-stream-viewport"]');
      expect(vp?.getAttribute('data-stream-url')).toBe(
        'https://media.example.test/cam_living_room/whep',
      );
      expect(vp?.getAttribute('data-poster')).toBe('https://media.example.test/snap.jpg');
      expect(vp?.getAttribute('data-suspended')).toBe('false');

      const ann = host.querySelector('[data-testid="mock-annotations"]');
      expect(ann?.getAttribute('data-height')).toBe('540');
      expect(ann?.getAttribute('data-clock')).toBe('250');
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('tracks IntersectionObserver visibility and keeps suspended connection when paused with keepConnection=true', async () => {
    let ioCallback: ((entries: IntersectionObserverEntry[]) => void) | null = null;
    const disconnect = vi.fn();
    globalThis.IntersectionObserver = class MockIO {
      constructor(cb: (entries: IntersectionObserverEntry[]) => void) {
        ioCallback = cb;
      }
      observe() {}
      unobserve() {}
      disconnect() {
        disconnect();
      }
      takeRecords() {
        return [];
      }
      root = null;
      rootMargin = '';
      thresholds = [];
    } as unknown as typeof IntersectionObserver;

    mockWebcamSession.mockReturnValue({ isPublishing: false });
    mockDebugStream.mockReturnValue({
      data: { streamUrl: 'https://media.example.test/whep', snapshotUrl: null },
      error: false,
      clockOffsetMs: 0,
    });
    mockLivePeople.mockReturnValue([]);

    const host = document.createElement('div');
    const root = createRoot(host);

    try {
      await act(async () =>
        root.render(<LiveCameraViewport camera={makeCamera()} paused keepConnection compact />),
      );
      expect(mockDebugStream).toHaveBeenLastCalledWith('cam-1', false, true, 2000);
      const vp = host.querySelector('[data-testid="mock-stream-viewport"]');
      expect(vp?.getAttribute('data-suspended')).toBe('true');
      // compact + paused suppresses annotations
      expect(host.querySelector('[data-testid="mock-annotations"]')).toBeNull();

      await act(async () => {
        ioCallback?.([{ isIntersecting: true } as IntersectionObserverEntry]);
      });
    } finally {
      await act(async () => root.unmount());
      expect(disconnect).toHaveBeenCalled();
    }
  });

  it('renders Vietnamese placeholders and notifies unavailable/connecting statuses when stream is not ready', async () => {
    delete (globalThis as { IntersectionObserver?: typeof IntersectionObserver })
      .IntersectionObserver;
    mockWebcamSession.mockReturnValue({ isPublishing: false });
    mockDebugStream.mockReturnValue({ data: null, error: false, clockOffsetMs: 0 });
    mockLivePeople.mockReturnValue([]);

    const host = document.createElement('div');
    const root = createRoot(host);
    const onStatusChange = vi.fn();

    try {
      await act(async () =>
        root.render(
          <LiveCameraViewport
            camera={makeCamera({ isEnabled: false, runtimeStatus: 'DISABLED' })}
            onStatusChange={onStatusChange}
          />,
        ),
      );
      expect(host.textContent).toContain('Camera đang tắt');
      expect(onStatusChange).toHaveBeenLastCalledWith('unavailable');

      await act(async () =>
        root.render(
          <LiveCameraViewport
            camera={makeCamera({ runtimeStatus: 'OFFLINE' })}
            onStatusChange={onStatusChange}
          />,
        ),
      );
      expect(host.textContent).toContain('Chưa kết nối được camera');
      expect(onStatusChange).toHaveBeenLastCalledWith('unavailable');

      await act(async () =>
        root.render(
          <LiveCameraViewport
            camera={makeCamera({ runtimeStatus: 'STARTING' })}
            onStatusChange={onStatusChange}
          />,
        ),
      );
      expect(host.textContent).toContain('Đang chờ luồng camera');
      expect(onStatusChange).toHaveBeenLastCalledWith('connecting');

      mockDebugStream.mockReturnValue({ data: null, error: true, clockOffsetMs: 0 });
      await act(async () =>
        root.render(
          <LiveCameraViewport camera={makeCamera()} compact onStatusChange={onStatusChange} />,
        ),
      );
      expect(host.textContent).toContain('Chưa kết nối được camera');
      expect(host.textContent).not.toContain('Hình ảnh sẽ xuất hiện');
      expect(onStatusChange).toHaveBeenLastCalledWith('unavailable');
    } finally {
      await act(async () => root.unmount());
    }
  });
});
