// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { CameraCard } from '../CameraCard';
import type { Camera } from '@/types';

const mockCam: Camera = {
  id: 'c1',
  deviceId: 'd1',
  name: 'Camera Sanh Chinh',
  slug: 'cam_sanh_chinh',
  rtspUrl: 'rtsp://192.168.1.100',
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
    displayName: 'rtsp://192.168.1.100',
    isPublishing: true,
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
  zoneCount: 3,
  createdAt: '2026-03-01T00:00:00.000Z',
};

describe('CameraCard component', () => {
  it('hien thi day du ten, slug, nguon, fps, so zone', () => {
    const html = renderToStaticMarkup(
      <CameraCard
        camera={mockCam}
        isSelected={false}
        isAdmin={true}
        onSelect={vi.fn()}
        onToggleState={vi.fn()}
      />,
    );

    expect(html).toContain('Camera Sanh Chinh');
    expect(html).toContain('cam_sanh_chinh');
    expect(html).toContain('5 FPS');
    expect(html).toContain('3 vùng');
    expect(html).toContain('Đang bật');
    expect(html).toContain('Detection: Bật');
    expect(html).toContain('Frigate: Đã đồng bộ');
  });

  it('hien thi loi gan nhat da duoc backend lam sach', () => {
    const html = renderToStaticMarkup(
      <CameraCard
        camera={{
          ...mockCam,
          runtimeStatus: 'FAILED',
          source: { ...mockCam.source, lastError: 'Không thể kết nối rtsp://***:***@camera/live' },
        }}
        isSelected={false}
        isAdmin={true}
        onSelect={vi.fn()}
        onToggleState={vi.fn()}
      />,
    );

    expect(html).toContain('Không thể kết nối');
    expect(html).not.toContain('secret');
  });

  it('an switch toggle neu nguoi dung khong phai ADMIN', () => {
    const html = renderToStaticMarkup(
      <CameraCard
        camera={mockCam}
        isSelected={false}
        isAdmin={false}
        onSelect={vi.fn()}
        onToggleState={vi.fn()}
      />,
    );

    expect(html).toContain('Camera Sanh Chinh');
    expect(html).not.toContain('checkbox');
    expect(html).not.toContain('Điều khiển:');
  });
});

describe('CameraCard interactions and variant labels', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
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

  it('handles click, keyboard selection, stopped propagation on switch, and variant badges', async () => {
    const onSelect = vi.fn();
    const onToggleState = vi.fn();

    await act(async () => {
      root.render(
        <CameraCard
          camera={{
            ...mockCam,
            isEnabled: false,
            detectionEnabled: false,
            sourceType: 'BROWSER_WEBCAM',
            frigateSync: { ...mockCam.frigateSync, status: 'FAILED' },
          }}
          isSelected={true}
          isAdmin={true}
          isToggling={false}
          onSelect={onSelect}
          onToggleState={onToggleState}
        />,
      );
    });

    expect(host.textContent).toContain('Webcam');
    expect(host.textContent).toContain('Detection: Tắt');
    expect(host.textContent).toContain('Frigate: Lỗi');
    expect(host.textContent).toContain('Đang tắt');

    const card = host.querySelector('[role="button"]') as HTMLElement;
    const checkbox = host.querySelector('input[type="checkbox"]') as HTMLInputElement;

    await act(async () => {
      card.click();
      card.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      card.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
      card.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
      checkbox.parentElement?.parentElement?.click();
      checkbox.click();
    });

    expect(onSelect).toHaveBeenCalledTimes(3);
    expect(onToggleState).toHaveBeenCalledWith('c1', true);

    // VIDEO_FILE + PENDING sync + isToggling true disables switch
    await act(async () => {
      root.render(
        <CameraCard
          camera={{
            ...mockCam,
            sourceType: 'VIDEO_FILE',
            frigateSync: { ...mockCam.frigateSync, status: 'PENDING' },
          }}
          isSelected={false}
          isAdmin={true}
          isToggling={true}
          onSelect={onSelect}
          onToggleState={onToggleState}
        />,
      );
    });
    expect(host.textContent).toContain('File Video');
    expect(host.textContent).toContain('Frigate: Đang chờ');
    expect((host.querySelector('input[type="checkbox"]') as HTMLInputElement).disabled).toBe(true);
  });
});
