// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Camera } from '@/types';

const mockDebugStream = vi.fn();
const mockWebcamSession = vi.fn();
const mockLivePeople = vi.fn();

vi.mock('../live/use-camera-debug-stream', () => ({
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
    onStatusChange,
    children,
  }: {
    onStatusChange?: (status: 'live' | 'connecting' | 'unavailable') => void;
    children?: (overlayHeight: number) => React.ReactNode;
  }) => (
    <div data-testid="mock-tile-viewport">
      <button
        type="button"
        data-testid="emit-live"
        onClick={(e) => {
          e.stopPropagation();
          onStatusChange?.('live');
        }}
      >
        live
      </button>
      <button
        type="button"
        data-testid="emit-unavailable"
        onClick={(e) => {
          e.stopPropagation();
          onStatusChange?.('unavailable');
        }}
      >
        unavailable
      </button>
      {typeof children === 'function' ? children(720) : children}
    </div>
  ),
}));

vi.mock('../CameraAnnotations', () => ({
  CameraAnnotations: ({ cameraId, height }: { cameraId: string; height: number }) => (
    <div
      data-testid="mock-tile-annotations"
      data-camera-id={cameraId}
      data-height={String(height)}
    />
  ),
}));

import { CameraGridTile } from '../CameraGridTile';

function makeCamera(overrides: Partial<Camera> = {}): Camera {
  return {
    id: 'cam-tile-1',
    deviceId: 'dev-1',
    name: 'Hành lang',
    slug: 'cam_hallway',
    rtspUrl: 'rtsp://10.0.0.10:554/stream',
    detectWidth: 1280,
    detectHeight: 720,
    fps: 10,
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
      detectFps: 10,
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
    debugCapabilities: { personBoundary: true, zoneBoundary: true },
    configVersion: 1,
    syncStatus: 'SYNCED',
    zoneCount: 0,
    createdAt: '2026-03-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('CameraGridTile', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('transitions from STARTING to LIVE and FAILED based on playback status and renders annotations + OSD', async () => {
    Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
      value: true,
      configurable: true,
    });
    mockWebcamSession.mockReturnValue({ isPublishing: false });
    mockDebugStream.mockReturnValue({
      data: { streamUrl: 'https://media.example.test/cam_hallway/whep', snapshotUrl: null },
      error: false,
      clockOffsetMs: 100,
    });
    mockLivePeople.mockReturnValue([]);

    const onSelect = vi.fn();
    const onSwitchToList = vi.fn();
    const onToggleState = vi.fn();
    const onToggleFocus = vi.fn();

    const host = document.createElement('div');
    const root = createRoot(host);

    try {
      await act(async () =>
        root.render(
          <CameraGridTile
            camera={makeCamera()}
            isAdmin
            isFocused
            currentTimeString="14:00:00"
            onSelect={onSelect}
            onSwitchToList={onSwitchToList}
            onToggleState={onToggleState}
            onToggleFocus={onToggleFocus}
          />,
        ),
      );

      expect(host.textContent).toContain('MAIN - 10.00 FPS | 1280x720 | RTSP');
      expect(host.querySelector('[data-testid="mock-tile-annotations"]')).toBeNull();

      await act(async () => {
        host.querySelector<HTMLButtonElement>('[data-testid="emit-live"]')?.click();
      });
      expect(host.querySelector('[data-testid="mock-tile-annotations"]')).not.toBeNull();
      expect(host.textContent).toContain('LIVE');

      await act(async () => {
        host.querySelector<HTMLButtonElement>('[data-testid="emit-unavailable"]')?.click();
      });
      expect(host.querySelector('[data-testid="mock-tile-annotations"]')).toBeNull();
      expect(host.textContent).toContain('FAILED');

      const screen = host.querySelector<HTMLElement>('[role="button"]')!;
      await act(async () => {
        screen.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        screen.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
      });
      expect(onSelect).toHaveBeenCalledTimes(2);

      const buttons = Array.from(host.querySelectorAll('button')).filter(
        (b) => !b.dataset.testid?.startsWith('emit-'),
      );
      expect(buttons.map((b) => b.textContent)).toEqual(['Thu nhỏ', 'Chi tiết', 'Tắt']);
      await act(async () => {
        buttons[0].click();
        buttons[1].click();
        buttons[2].click();
      });
      expect(onToggleFocus).toHaveBeenCalledOnce();
      expect(onSwitchToList).toHaveBeenCalledWith('cam-tile-1');
      expect(onToggleState).toHaveBeenCalledWith('cam-tile-1', false);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('handles disabled, error/no-signal, connecting, VIDEO_FILE/BROWSER_WEBCAM labels, and hidden OSD', async () => {
    mockWebcamSession.mockReturnValue({ isPublishing: true });
    mockDebugStream.mockReturnValue({ data: null, error: false, clockOffsetMs: 0 });
    mockLivePeople.mockReturnValue([]);

    const host = document.createElement('div');
    const root = createRoot(host);

    try {
      await act(async () =>
        root.render(
          <CameraGridTile
            camera={makeCamera({
              isEnabled: false,
              runtimeStatus: 'DISABLED',
              sourceType: 'VIDEO_FILE',
              detectWidth: 0,
              detectHeight: 0,
            })}
            isAdmin={false}
            showOsd={false}
            showDetections={false}
            currentTimeString="14:00:05"
            onSelect={() => {}}
            onSwitchToList={() => {}}
            onToggleState={() => {}}
          />,
        ),
      );
      expect(host.textContent).toContain('CAMERA ĐANG TẮT');
      expect(host.textContent).toContain('VIDEO•10 FPS•1280x720');
      expect(host.textContent).not.toContain('MAIN -');

      await act(async () =>
        root.render(
          <CameraGridTile
            camera={makeCamera({
              isEnabled: true,
              runtimeStatus: 'STARTING',
              sourceType: 'BROWSER_WEBCAM',
            })}
            currentTimeString="14:00:10"
            onSelect={() => {}}
            onSwitchToList={() => {}}
            onToggleState={() => {}}
          />,
        ),
      );
      expect(host.textContent).toContain('ĐANG KẾT NỐI LUỒNG...');
      expect(host.textContent).toContain('WEBCAM');

      mockDebugStream.mockReturnValue({ data: null, error: true, clockOffsetMs: 0 });
      await act(async () =>
        root.render(
          <CameraGridTile
            camera={makeCamera({ isEnabled: true, runtimeStatus: 'FAILED' })}
            isAdmin
            currentTimeString="14:00:15"
            onSelect={() => {}}
            onSwitchToList={() => {}}
            onToggleState={() => {}}
          />,
        ),
      );
      expect(host.textContent).toContain('MẤT TÍN HIỆU (NO SIGNAL)');
      expect(host.textContent).toContain('Tắt');
    } finally {
      await act(async () => root.unmount());
    }
  });
});
