// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { CameraView } from '../CameraView';
import * as camerasClient from '@/lib/cameras-client';
import { clearCameraListCache, type UseCamerasReturn } from '@/hooks/useCameras';
import { stopWebcamSession } from '../source/webcam-session-manager';
import type { Camera } from '@/types';

const hookMocks = vi.hoisted(() => ({
  useCamerasOverride: null as (() => UseCamerasReturn) | null,
}));

vi.mock('@/hooks/useCameras', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/useCameras')>();
  return {
    ...actual,
    useCameras: (...args: Parameters<typeof actual.useCameras>) =>
      hookMocks.useCamerasOverride ? hookMocks.useCamerasOverride() : actual.useCameras(...args),
  };
});

vi.mock('../CameraPreview', () => ({
  CameraPreview: ({ camera, fitHeight }: { camera: Camera; fitHeight?: boolean }) => (
    <div data-testid="camera-preview" data-fit={String(Boolean(fitHeight))}>
      {camera.name}
    </div>
  ),
}));

vi.mock('../CameraSourceForm', () => ({
  CameraSourceForm: ({ onSourceUpdated }: { onSourceUpdated?: () => void }) => (
    <button type="button" data-testid="source-updated" onClick={onSourceUpdated}>
      Mock Source Form
    </button>
  ),
}));

vi.mock('../CameraSettingsPanel', () => ({
  CameraSettingsPanel: ({ onSynced }: { onSynced?: () => void }) => (
    <button type="button" data-testid="frigate-synced" onClick={onSynced}>
      Mock Settings Panel
    </button>
  ),
}));

vi.mock('../CameraGridView', () => ({
  CameraGridView: (props: {
    cameras: Camera[];
    onSelectCamera: (id: string) => void;
    onSwitchToList: (id?: string) => void;
    onToggleState: (id: string, isEnabled: boolean) => void;
    toolbarActions?: React.ReactNode;
  }) => (
    <div data-testid="camera-grid">
      {props.toolbarActions}
      <button type="button" data-testid="grid-select" onClick={() => props.onSelectCamera('c2')}>
        Grid Select
      </button>
      <button type="button" data-testid="grid-list" onClick={() => props.onSwitchToList('c2')}>
        Grid To List
      </button>
      <button
        type="button"
        data-testid="grid-toggle"
        onClick={() => props.onToggleState('c1', false)}
      >
        Grid Toggle
      </button>
    </div>
  ),
}));

vi.mock('@/components/household/AddCameraButton', () => ({
  AddCameraButton: ({ onCreated }: { onCreated: (id: string) => void }) => (
    <button type="button" data-testid="add-camera-mock" onClick={() => onCreated('c-new')}>
      Thêm camera
    </button>
  ),
}));

vi.mock('../source/webcam-session-manager', () => ({
  stopWebcamSession: vi.fn(),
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
    runtimeStatus: 'FAILED',
    source: {
      type: 'RTSP',
      displayName: 'rtsp://192.168.1.101',
      isPublishing: false,
      lastError: null,
      requiresBrowserPublisher: false,
    },
    frigateSync: {
      status: 'FAILED',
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
    syncStatus: 'FAILED',
    zoneCount: 1,
    createdAt: '2026-03-01T00:00:00.000Z',
  },
];

describe('CameraView component', () => {
  beforeEach(() => {
    hookMocks.useCamerasOverride = null;
    clearCameraListCache();
    vi.spyOn(camerasClient, 'fetchCameras').mockResolvedValue(mockCameras);
  });

  afterEach(() => {
    hookMocks.useCamerasOverride = null;
    vi.restoreAllMocks();
  });

  it('hiển thị đầy đủ tiêu đề, các thẻ tóm tắt và danh sách camera', () => {
    const html = renderToStaticMarkup(
      <CameraView
        user={{
          id: '1',
          email: 'admin@camerai.local',
          fullName: 'Admin User',
          role: 'ADMIN',
          isActive: true,
          createdAt: '2026-09-24T00:00:00.000Z',
        }}
      />,
    );

    expect(html).toContain('Quản lý Camera &amp; Nguồn phát');
    expect(html).toContain('Tổng số camera');
    expect(html).toContain('Làm mới');
  });

  it('render giao diện cho viewer bình thường', () => {
    const html = renderToStaticMarkup(
      <CameraView
        user={{
          id: '2',
          email: 'viewer@camerai.local',
          fullName: 'Viewer User',
          role: 'VIEWER',
          isActive: true,
          createdAt: '2026-09-24T00:00:00.000Z',
        }}
      />,
    );

    expect(html).toContain('Camera trực tiếp');
    expect(html).not.toContain('Cấu hình nguồn phát');
    expect(html).not.toContain('Lỗi kết nối');
  });

  it('hiển thị nút toggle chuyển đổi giữa Dạng danh sách và Lưới toàn bộ cam', () => {
    const html = renderToStaticMarkup(
      <CameraView
        user={{
          id: '1',
          email: 'admin@camerai.local',
          fullName: 'Admin User',
          role: 'ADMIN',
          isActive: true,
          createdAt: '2026-09-24T00:00:00.000Z',
        }}
      />,
    );

    expect(html).toContain('Dạng danh sách');
    expect(html).toContain('Lưới toàn bộ cam');
  });
});

describe('CameraView interactive flows', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    hookMocks.useCamerasOverride = null;
    await act(async () => {
      root.unmount();
    });
    host.remove();
  });

  it('supports admin list/grid/detail tabs, toggle stopping webcam, add camera, error retry, and child callbacks', async () => {
    const loadCameras = vi.fn().mockResolvedValue(undefined);
    const selectCamera = vi.fn();
    const toggleCamera = vi.fn().mockResolvedValue(true);

    hookMocks.useCamerasOverride = () => ({
      cameras: mockCameras,
      selectedCameraId: 'c1',
      selectedCamera: mockCameras[0]!,
      isLoading: false,
      error: 'Network glitch',
      toggleLoadingMap: {},
      loadCameras,
      selectCamera,
      toggleCamera,
    });

    const adminUser = {
      id: '1',
      email: 'admin@camerai.local',
      fullName: 'Admin',
      role: 'ADMIN' as const,
      isActive: true,
      createdAt: '2026-09-24T00:00:00.000Z',
    };

    await act(async () => {
      root.render(<CameraView user={adminUser} />);
    });

    expect(host.textContent).toContain('Network glitch');

    // Error retry and top refresh buttons
    const retryBtn = Array.from(host.querySelectorAll('button')).find(
      (b) => b.textContent === 'Thử lại',
    );
    const refreshBtn = Array.from(host.querySelectorAll('button')).find(
      (b) => b.getAttribute('title') === 'Làm mới trạng thái',
    );
    await act(async () => {
      retryBtn?.click();
      refreshBtn?.click();
      (host.querySelector('[data-testid="add-camera-mock"]') as HTMLButtonElement).click();
    });
    expect(loadCameras).toHaveBeenCalledTimes(3);
    expect(selectCamera).toHaveBeenCalledWith('c-new');

    // Toggle camera OFF via detail header -> calls stopWebcamSession and toggleCamera
    const turnOffBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Tắt camera'),
    );
    await act(async () => {
      turnOffBtn?.click();
    });
    expect(stopWebcamSession).toHaveBeenCalledWith('c1');
    expect(toggleCamera).toHaveBeenCalledWith('c1', false);

    // Detail tabs: source, frigate, preview + callbacks
    const tabSource = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Cấu hình nguồn phát'),
    );
    const tabFrigate = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Cài đặt Frigate'),
    );
    const tabPreview = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Xem trực tiếp và chẩn đoán'),
    );
    await act(async () => {
      tabSource?.click();
      (host.querySelector('[data-testid="source-updated"]') as HTMLButtonElement).click();
      tabFrigate?.click();
      (host.querySelector('[data-testid="frigate-synced"]') as HTMLButtonElement).click();
      tabPreview?.click();
    });
    expect(loadCameras).toHaveBeenCalledTimes(5);

    // CameraList callbacks (toggle & select)
    const camSwitch = host.querySelector('[aria-label="Bật hoặc tắt Bếp"]') as HTMLInputElement;
    await act(async () => {
      camSwitch.click();
    });
    expect(toggleCamera).toHaveBeenCalledWith('c2', true);

    // Switch to grid view, invoke grid callbacks, switch back to list
    const gridBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Lưới toàn bộ cam'),
    );
    await act(async () => {
      gridBtn?.click();
    });
    expect(localStorage.getItem('camerai_view_mode')).toBe('grid');

    await act(async () => {
      (host.querySelector('[data-testid="grid-select"]') as HTMLButtonElement).click();
      (host.querySelector('[data-testid="grid-toggle"]') as HTMLButtonElement).click();
      (host.querySelector('[data-testid="grid-list"]') as HTMLButtonElement).click();
    });
    expect(selectCamera).toHaveBeenCalledWith('c2');
    expect(stopWebcamSession).toHaveBeenCalledWith('c1');
    expect(localStorage.getItem('camerai_view_mode')).toBe('list');
  });

  it('handles empty selection and VIEWER mode defaults', async () => {
    const loadCameras = vi.fn().mockResolvedValue(undefined);
    const selectCamera = vi.fn();
    hookMocks.useCamerasOverride = () => ({
      cameras: mockCameras,
      selectedCameraId: null,
      selectedCamera: null,
      isLoading: true,
      error: null,
      toggleLoadingMap: { c1: true },
      loadCameras,
      selectCamera,
      toggleCamera: vi.fn().mockResolvedValue(true),
    });

    await act(async () => {
      root.render(
        <CameraView
          user={{
            id: '2',
            email: 'viewer@camerai.local',
            fullName: 'Viewer',
            role: 'VIEWER',
            isActive: true,
            createdAt: '2026-09-24T00:00:00.000Z',
          }}
        />,
      );
    });

    // Viewer starts in grid mode with toolbarActions refresh button; switching to list shows empty detail
    expect(host.querySelector('[data-testid="camera-grid"]')).not.toBeNull();
    await act(async () => {
      (host.querySelector('[data-testid="grid-list"]') as HTMLButtonElement).click();
    });
    expect(host.textContent).toContain('Vui lòng chọn một camera để xem trực tiếp.');
  });
});
