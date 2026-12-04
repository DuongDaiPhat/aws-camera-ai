// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { CameraGridView } from '../CameraGridView';
import type { Camera } from '@/types';

vi.mock('../live/use-camera-debug-stream', () => ({
  useCameraDebugStream: () => ({
    data: { streamUrl: 'https://media.example.test/cam/whep' },
    error: false,
    clockOffsetMs: 1200,
  }),
}));
vi.mock('../live/use-live-person-detections', () => ({
  useLivePersonDetections: () => [],
}));
vi.mock('../CameraStreamViewport', () => ({
  CameraStreamViewport: ({
    onStatusChange,
    children,
  }: React.ComponentProps<typeof import('../CameraStreamViewport').CameraStreamViewport>) => (
    <div>
      <button
        onClick={(event) => {
          event.stopPropagation();
          onStatusChange?.('live');
        }}
      >
        Receive video
      </button>
      {typeof children === 'function' ? children(720) : children}
    </div>
  ),
}));
vi.mock('../CameraAnnotations', () => ({
  CameraAnnotations: ({
    cameraId,
    clockOffsetMs,
    height,
  }: React.ComponentProps<typeof import('../CameraAnnotations').CameraAnnotations>) => (
    <div data-overlay={cameraId}>
      {clockOffsetMs}/{height}
    </div>
  ),
}));

const mockCameras: Camera[] = [
  {
    id: 'c1',
    deviceId: 'd1',
    name: 'Phòng khách',
    slug: 'cam_living_room',
    rtspUrl: 'rtsp://192.168.1.100',
    detectWidth: 1280,
    detectHeight: 720,
    fps: 5,
    timezone: 'Asia/Ho_Chi_Minh',
    isEnabled: true,
    detectionEnabled: true,
    retentionDays: 7,
    sourceType: 'BROWSER_WEBCAM',
    runtimeStatus: 'ONLINE',
    source: {
      type: 'BROWSER_WEBCAM',
      displayName: null,
      isPublishing: true,
      lastError: null,
      requiresBrowserPublisher: true,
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
    zoneCount: 2,
    createdAt: '2026-03-01T00:00:00.000Z',
  },
  {
    id: 'c2',
    deviceId: 'd1',
    name: 'Bếp',
    slug: 'cam_kitchen',
    rtspUrl: 'rtsp://192.168.1.101',
    detectWidth: 1280,
    detectHeight: 720,
    fps: 5,
    timezone: 'Asia/Ho_Chi_Minh',
    isEnabled: false,
    detectionEnabled: true,
    retentionDays: 7,
    sourceType: 'RTSP',
    runtimeStatus: 'DISABLED',
    source: {
      type: 'RTSP',
      displayName: 'rtsp://192.168.1.101',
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
  },
];

describe('CameraGridView interactions', () => {
  it('paginates shared cameras, focuses a tile and toggles live overlays', async () => {
    const cameras = Array.from({ length: 7 }, (_, index) => ({
      ...mockCameras[0],
      id: String(index),
      name: `Camera ${index + 1}`,
    }));
    const host = document.createElement('div');
    const root = createRoot(host);
    const onSelectCamera = vi.fn();
    const onSwitchToList = vi.fn();
    const onToggleState = vi.fn();
    const button = (label: string, index = 0) =>
      Array.from(host.querySelectorAll('button')).filter((node) => node.textContent === label)[
        index
      ];
    const click = (label: string, index = 0) => act(async () => button(label, index).click());
    const render = (isViewer: boolean) =>
      act(async () =>
        root.render(
          <CameraGridView
            cameras={cameras}
            isViewer={isViewer}
            isAdmin={!isViewer}
            onSelectCamera={onSelectCamera}
            onSwitchToList={onSwitchToList}
            onToggleState={onToggleState}
          />,
        ),
      );
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    try {
      await render(true);
      expect(host.querySelectorAll('h4')).toHaveLength(4);
      await click('Trang sau');
      expect(host.querySelector('[role=status]')?.textContent?.trim()).toBe('2 / 2');
      expect(host.querySelector('h4')?.textContent).toBe('Camera 5');
      await click('Trang trước');
      await click('Lưới 3x2');
      expect(host.querySelectorAll('h4')).toHaveLength(6);
      await click('1 camera');
      expect(host.querySelectorAll('h4')).toHaveLength(1);
      await click('Lưới 2x2');
      await click('Phóng to', 1);
      expect(host.querySelector('h4')?.textContent).toBe('Camera 2');
      expect(host.querySelector('nav')).toBeNull();
      await click('Receive video');
      expect(host.querySelector('[data-overlay="1"]')?.textContent).toBe('1200/720');
      expect(host.textContent).toContain('LIVE');
      await click('AI Box: BẬT');
      expect(host.querySelector('[data-overlay]')).toBeNull();
      await click('OSD: BẬT');
      expect(host.textContent).not.toContain('MAIN -');
      const tile = host.querySelector('[role=button]')!;
      await act(async () =>
        tile.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })),
      );
      expect(onSelectCamera).not.toHaveBeenCalled();
      await act(async () =>
        tile.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })),
      );
      expect(onSelectCamera).toHaveBeenCalledWith('1');
      await click('Chi tiết');
      expect(onSwitchToList).toHaveBeenCalledWith('1');
      await click('Hiện tất cả (7)');
      expect(host.querySelectorAll('h4')).toHaveLength(4);
      await render(false);
      await click('Tắt');
      expect(onToggleState).toHaveBeenCalledWith('0', false);
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  });
});

describe('CameraGridView component', () => {
  it('hiển thị đầy đủ thanh công cụ giám sát, số lượng camera và các ô camera', () => {
    const html = renderToStaticMarkup(
      <CameraGridView
        cameras={mockCameras}
        onSelectCamera={vi.fn()}
        onSwitchToList={vi.fn()}
        onToggleState={vi.fn()}
      />,
    );

    expect(html).toContain('Tường giám sát toàn bộ Camera');
    expect(html).toContain('1/2 Camera đang online');
    expect(html).toContain('Lưới 2x2');
    expect(html).toContain('Lưới 3x2');
    expect(html).toContain('Phòng khách');
    expect(html).toContain('Bếp');
    expect(html).toContain('Dạng danh sách');
  });

  it('hiển thị thông báo khi hệ thống chưa có camera nào', () => {
    const html = renderToStaticMarkup(
      <CameraGridView
        cameras={[]}
        onSelectCamera={vi.fn()}
        onSwitchToList={vi.fn()}
        onToggleState={vi.fn()}
      />,
    );

    expect(html).toContain('Chưa có camera nào trong hệ thống');
    expect(html).toContain('Quay lại danh sách');
  });

  it('hiển thị đúng thông số kỹ thuật và trạng thái mất tín hiệu khi camera tắt', () => {
    const html = renderToStaticMarkup(
      <CameraGridView
        cameras={mockCameras}
        onSelectCamera={vi.fn()}
        onSwitchToList={vi.fn()}
        onToggleState={vi.fn()}
      />,
    );

    expect(html).toContain('CAMERA ĐANG TẮT');
    expect(html).toContain('5 FPS');
    expect(html).toContain('1280x720');
  });

  it('giới hạn lưới người xem theo trang và chỉ hiện bật tắt cho người quản lý', () => {
    const cameras = Array.from({ length: 7 }, (_, index) => ({
      ...mockCameras[0],
      id: String(index),
      name: `Camera kiểm thử ${index + 1}`,
    }));
    function render(isAdmin: boolean) {
      return renderToStaticMarkup(
        <CameraGridView
          cameras={cameras}
          isViewer={!isAdmin}
          isAdmin={isAdmin}
          onSelectCamera={vi.fn()}
          onSwitchToList={vi.fn()}
          onToggleState={vi.fn()}
        />,
      );
    }
    const viewer = render(false);
    expect(viewer).toContain('Camera kiểm thử 4');
    expect(viewer).not.toContain('Camera kiểm thử 5');
    expect(viewer).toContain('Trang sau');
    expect(viewer).not.toContain('Dạng danh sách');
    expect(viewer).not.toContain('title="Tắt camera"');
    expect(render(true)).toContain('title="Tắt camera"');
  });
});
