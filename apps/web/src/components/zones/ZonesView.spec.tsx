// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearCameraListCache } from '@/hooks/useCameras';
import { fetchCameras, retryFrigateSync } from '@/lib/cameras-client';
import type { Camera, CameraPreview, CurrentUser, Zone } from '@/types';
import { ZonesView } from './ZonesView';

const mocks = vi.hoisted(() => ({
  useCamerasOverride: null as ((...args: unknown[]) => unknown) | null,
  snapshot: {
    preview: null as CameraPreview | null,
    isLoading: false,
    error: null as string | null,
    reload: vi.fn(),
  },
  zones: {
    zones: [] as Zone[],
    isLoading: false,
    error: null as string | null,
    reload: vi.fn(),
    add: vi.fn(),
    save: vi.fn(),
    remove: vi.fn(),
  },
}));

vi.mock('@/hooks', async () => {
  const realUseCameras = (await import('@/hooks/useCameras')).useCameras;
  return {
    useCameras: (...args: Parameters<typeof realUseCameras>) =>
      mocks.useCamerasOverride ? mocks.useCamerasOverride(...args) : realUseCameras(...args),
    useCameraSnapshot: () => mocks.snapshot,
    useZones: () => mocks.zones,
  };
});

vi.mock('@/lib/cameras-client', () => ({
  fetchCameras: vi.fn(),
  retryFrigateSync: vi.fn(),
  updateCameraState: vi.fn(),
}));

function makeCamera(id: string, name: string, overrides?: Partial<Camera>): Camera {
  return {
    id,
    name,
    slug: id,
    isEnabled: true,
    runtimeStatus: 'ONLINE',
    frigateSync: { status: 'SYNCED' },
    sourceType: 'RTSP',
    rtspUrl: 'rtsp://cam/1',
    fps: 10,
    detectionEnabled: true,
    syncStatus: 'SYNCED',
    source: {},
    ...overrides,
  } as Camera;
}

function makeZone(overrides?: Partial<Zone>): Zone {
  return {
    id: 'zone-1',
    cameraId: 'cam-1',
    name: 'Ban công',
    slug: 'ban_cong',
    zoneType: 'RESTRICTED',
    polygon: [
      [0.1, 0.1],
      [0.8, 0.1],
      [0.5, 0.8],
    ],
    minDwellSeconds: 4,
    activeFrom: '06:00',
    activeTo: '22:00',
    isEnabled: true,
    ...overrides,
  };
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function makePointerEvent(type: string, coords: { clientX: number; clientY: number }) {
  const EventCtor = typeof PointerEvent !== 'undefined' ? PointerEvent : MouseEvent;
  const event = new EventCtor(type, {
    bubbles: true,
    cancelable: true,
    clientX: coords.clientX,
    clientY: coords.clientY,
  });
  Object.defineProperty(event, 'pointerId', { value: 1 });
  return event;
}

it('never shows another account’s cached zone cameras while loading the new account', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  mocks.useCamerasOverride = null;
  mocks.snapshot = { preview: null, isLoading: false, error: null, reload: vi.fn() };
  mocks.zones = {
    zones: [],
    isLoading: false,
    error: null,
    reload: vi.fn(),
    add: vi.fn(),
    save: vi.fn(),
    remove: vi.fn(),
  };

  const host = document.createElement('div');
  const root = createRoot(host);
  const camera = (id: string, name: string) => makeCamera(id, name);
  const user = (id: string) => ({ id, role: 'CAREGIVER' }) as CurrentUser;
  let resolveNew!: (cameras: Camera[]) => void;
  vi.mocked(fetchCameras)
    .mockResolvedValueOnce([camera('camera-a', 'Cổng nhà A')])
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveNew = resolve;
        }),
    );
  const tabs = () => host.querySelector('[aria-label="Chọn camera"]');

  try {
    await act(async () => root.render(<ZonesView key="a" user={user('household-a')} />));
    expect(tabs()?.textContent).toContain('Cổng nhà A');
    await act(async () => root.render(<ZonesView key="b" user={user('household-b')} />));
    expect(tabs()?.querySelectorAll('button')).toHaveLength(0);
    await act(async () => resolveNew([camera('camera-b', 'Cổng nhà B')]));
    expect(tabs()?.textContent).toContain('Cổng nhà B');
    expect(tabs()?.textContent).not.toContain('Cổng nhà A');
  } finally {
    await act(async () => root.unmount());
    clearCameraListCache();
    vi.unstubAllGlobals();
  }
});

describe('ZonesView interactions and states', () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    vi.clearAllMocks();
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    mocks.snapshot = {
      preview: {
        cameraId: 'cam-1',
        url: 'https://example.test/snap.jpg',
        expiresAt: '2026-01-01T01:00:00Z',
        width: 1280,
        height: 720,
        capturedAt: '2026-01-01T00:00:00Z',
      },
      isLoading: false,
      error: null,
      reload: vi.fn(),
    };
    mocks.zones = {
      zones: [makeZone()],
      isLoading: false,
      error: null,
      reload: vi.fn(),
      add: vi.fn(),
      save: vi.fn(),
      remove: vi.fn(),
    };
  });

  afterEach(async () => {
    mocks.useCamerasOverride = null;
    await act(async () => {
      root.unmount();
    });
    host.remove();
    vi.restoreAllMocks();
  });

  it('renders empty cameras, camera error, snapshot loading/error reload, zones loading/error reload, and frigate retry', async () => {
    const loadCameras = vi.fn().mockResolvedValue(undefined);
    const selectCamera = vi.fn();
    mocks.useCamerasOverride = () => ({
      cameras: [],
      selectedCameraId: null,
      selectedCamera: null,
      isLoading: false,
      error: 'Không tải được camera',
      toggleLoadingMap: {},
      loadCameras,
      selectCamera,
      toggleCamera: vi.fn(),
    });

    await act(async () => {
      root.render(<ZonesView user={{ id: 'u1', role: 'ADMIN' } as CurrentUser} />);
    });
    expect(host.textContent).toContain('Chưa có camera để cấu hình.');
    expect(host.textContent).toContain('Không tải được camera');

    // Failed Frigate sync + snapshot loading + zones loading
    const cam1 = makeCamera('cam-1', 'Sân trước', {
      runtimeStatus: 'OFFLINE',
      frigateSync: { status: 'FAILED', configVersion: 1 },
    });
    const cam2 = makeCamera('cam-2', 'Phòng khách');
    mocks.useCamerasOverride = () => ({
      cameras: [cam1, cam2],
      selectedCameraId: 'cam-1',
      selectedCamera: cam1,
      isLoading: false,
      error: null,
      toggleLoadingMap: {},
      loadCameras,
      selectCamera,
      toggleCamera: vi.fn(),
    });
    mocks.snapshot = { preview: null, isLoading: true, error: null, reload: vi.fn() };
    mocks.zones = { ...mocks.zones, isLoading: true };

    await act(async () => {
      root.render(<ZonesView user={{ id: 'u1', role: 'ADMIN' } as CurrentUser} />);
    });
    expect(host.textContent).toContain('Đang tải ảnh xem trước…');
    expect(host.textContent).toContain('Đang tải vùng…');

    // Retry frigate sync success and failure paths
    vi.mocked(retryFrigateSync).mockResolvedValueOnce({
      cameraId: 'cam-1',
      configVersion: 1,
      syncStatus: 'SYNCED',
    });
    const retrySyncBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Thử lại'),
    );
    await act(async () => {
      retrySyncBtn?.click();
    });
    expect(retryFrigateSync).toHaveBeenCalledWith('cam-1');
    expect(loadCameras).toHaveBeenCalled();

    vi.mocked(retryFrigateSync).mockRejectedValueOnce(new Error('Sync failed'));
    await act(async () => {
      retrySyncBtn?.click();
    });
    expect(host.textContent).toContain('Sync failed');

    vi.mocked(retryFrigateSync).mockRejectedValueOnce('bad');
    await act(async () => {
      retrySyncBtn?.click();
    });
    expect(host.textContent).toContain('Không thể thử đồng bộ lại.');

    // Snapshot error + reload and zones error + reload
    mocks.snapshot = {
      preview: null,
      isLoading: false,
      error: 'Snapshot lỗi',
      reload: vi.fn(),
    };
    mocks.zones = { ...mocks.zones, isLoading: false, error: 'Zones lỗi', reload: vi.fn() };
    await act(async () => {
      root.render(<ZonesView user={{ id: 'u1', role: 'ADMIN' } as CurrentUser} />);
    });
    expect(host.textContent).toContain('Snapshot lỗi');
    expect(host.textContent).toContain('Zones lỗi');

    const snapshotReload = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Tải lại'),
    );
    const zonesRetry = Array.from(host.querySelectorAll('button')).find(
      (b) => b.textContent === 'Thử lại' && b.closest('aside'),
    );
    await act(async () => {
      snapshotReload?.click();
      zonesRetry?.click();
    });
    expect(mocks.snapshot.reload).toHaveBeenCalledTimes(1);
    expect(mocks.zones.reload).toHaveBeenCalledTimes(1);

    // Switch camera tab when no draft
    const cam2Tab = Array.from(
      host.querySelectorAll<HTMLButtonElement>('[aria-label="Chọn camera"] button'),
    )[1];
    await act(async () => {
      cam2Tab?.click();
    });
    expect(selectCamera).toHaveBeenCalledWith('cam-2');
  });

  it('supports VIEWER read-only mode and zone details for scheduled and all-day zones', async () => {
    const cam1 = makeCamera('cam-1', 'Sân trước');
    mocks.useCamerasOverride = () => ({
      cameras: [cam1],
      selectedCameraId: 'cam-1',
      selectedCamera: cam1,
      isLoading: false,
      error: null,
      toggleLoadingMap: {},
      loadCameras: vi.fn(),
      selectCamera: vi.fn(),
      toggleCamera: vi.fn(),
    });
    const allDayZone = makeZone({
      id: 'z-all',
      name: 'Hành lang',
      activeFrom: null,
      activeTo: null,
    });
    const scheduledZone = makeZone({ id: 'z-sched', name: 'Ban công' });
    mocks.zones = { ...mocks.zones, zones: [scheduledZone, allDayZone] };

    await act(async () => {
      root.render(<ZonesView user={{ id: 'u2', role: 'VIEWER' } as CurrentUser} />);
    });
    expect(host.textContent).toContain(
      'Bạn có quyền xem. Chỉ Quản trị viên mới được thay đổi vùng.',
    );
    expect(host.textContent).not.toContain('+ Thêm vùng');

    // Select scheduled zone via SVG group
    const svgZone = host.querySelector('svg g') as SVGGElement;
    await act(async () => {
      svgZone.dispatchEvent(makePointerEvent('pointerdown', { clientX: 10, clientY: 10 }));
    });
    expect(host.textContent).toContain('06:00–22:00');

    // Select all-day zone from list
    const listButtons = Array.from(host.querySelectorAll<HTMLButtonElement>('aside button'));
    await act(async () => {
      listButtons[1]?.click();
    });
    expect(host.textContent).toContain('Cả ngày');
  });

  it('supports admin create, draw polygon, beforeunload guard, camera switch confirm, and save errors', async () => {
    const cam1 = makeCamera('cam-1', 'Sân trước');
    const cam2 = makeCamera('cam-2', 'Cổng sau');
    const loadCameras = vi.fn().mockResolvedValue(undefined);
    const selectCamera = vi.fn();
    mocks.useCamerasOverride = () => ({
      cameras: [cam1, cam2],
      selectedCameraId: 'cam-1',
      selectedCamera: cam1,
      isLoading: false,
      error: null,
      toggleLoadingMap: {},
      loadCameras,
      selectCamera,
      toggleCamera: vi.fn(),
    });
    const createdZone = makeZone({ id: 'z-created', name: 'Khu mới' });
    mocks.zones.add = vi.fn().mockResolvedValueOnce(createdZone);

    await act(async () => {
      root.render(<ZonesView user={{ id: 'u1', role: 'ADMIN' } as CurrentUser} />);
    });

    const addBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('+ Thêm vùng'),
    );
    await act(async () => {
      addBtn?.click();
    });

    // Test beforeunload guard while draft is open
    const beforeUnload = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(beforeUnload);
    expect(beforeUnload.defaultPrevented).toBe(true);

    // Cancel camera switch via confirm(false), then confirm(true)
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValueOnce(false);
    const cam2Tab = Array.from(
      host.querySelectorAll<HTMLButtonElement>('[aria-label="Chọn camera"] button'),
    )[1];
    await act(async () => {
      cam2Tab?.click();
    });
    expect(selectCamera).not.toHaveBeenCalled();

    confirmSpy.mockReturnValueOnce(true);
    await act(async () => {
      cam2Tab?.click();
    });
    expect(selectCamera).toHaveBeenCalledWith('cam-2');

    // Draw 3 points on SVG and move a vertex
    const svg = host.querySelector('svg') as SVGSVGElement;
    vi.spyOn(svg, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      width: 100,
      height: 100,
      right: 100,
      bottom: 100,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    await act(async () => {
      svg.dispatchEvent(makePointerEvent('pointerdown', { clientX: 10, clientY: 10 }));
    });
    await act(async () => {
      svg.dispatchEvent(makePointerEvent('pointerdown', { clientX: 80, clientY: 10 }));
    });
    await act(async () => {
      svg.dispatchEvent(makePointerEvent('pointerdown', { clientX: 50, clientY: 80 }));
    });

    const circle = host.querySelector('circle') as SVGCircleElement;
    Object.assign(circle, {
      setPointerCapture: vi.fn(),
      hasPointerCapture: vi.fn(() => true),
      releasePointerCapture: vi.fn(),
    });
    if (!circle.ownerSVGElement) {
      Object.defineProperty(circle, 'ownerSVGElement', { value: svg, configurable: true });
    }
    await act(async () => {
      circle.dispatchEvent(makePointerEvent('pointermove', { clientX: 15, clientY: 15 }));
    });

    // Complete polygon button clears actionError; Cancel button closes draft, reopen & submit
    const nameInput = host.querySelector('form input') as HTMLInputElement;
    await act(async () => {
      setInputValue(nameInput, 'Khu mới');
    });
    const completeBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Hoàn tất polygon'),
    );
    await act(async () => {
      completeBtn?.click();
    });

    const form = host.querySelector('form') as HTMLFormElement;
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(mocks.zones.add).toHaveBeenCalledTimes(1);
    expect(loadCameras).toHaveBeenCalled();

    // Error handling when add rejects with Error and non-Error
    await act(async () => {
      addBtn?.click();
    });
    const svg2 = host.querySelector('svg') as SVGSVGElement;
    vi.spyOn(svg2, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      width: 100,
      height: 100,
      right: 100,
      bottom: 100,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    await act(async () => {
      svg2.dispatchEvent(makePointerEvent('pointerdown', { clientX: 10, clientY: 10 }));
    });
    await act(async () => {
      svg2.dispatchEvent(makePointerEvent('pointerdown', { clientX: 80, clientY: 10 }));
    });
    await act(async () => {
      svg2.dispatchEvent(makePointerEvent('pointerdown', { clientX: 50, clientY: 80 }));
    });
    await act(async () => {
      setInputValue(host.querySelector('form input') as HTMLInputElement, 'Lỗi lưu');
    });
    mocks.zones.add = vi.fn().mockRejectedValueOnce(new Error('Duplicate slug'));
    await act(async () => {
      host
        .querySelector('form')
        ?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(host.textContent).toContain('Duplicate slug');

    mocks.zones.add = vi.fn().mockRejectedValueOnce('raw');
    await act(async () => {
      host
        .querySelector('form')
        ?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(host.textContent).toContain('Không thể lưu vùng.');

    // Cancel editing draft via ZonePolygonEditor Hủy button
    const cancelEditorBtn = Array.from(host.querySelectorAll('button')).find(
      (b) => b.textContent === 'Hủy',
    );
    await act(async () => {
      cancelEditorBtn?.click();
    });
    expect(host.querySelector('form')).toBeNull();
  });

  it('supports admin edit, ZoneList discard confirm, delete cancel, delete error, and delete confirm', async () => {
    const cam1 = makeCamera('cam-1', 'Sân trước');
    const loadCameras = vi.fn().mockResolvedValue(undefined);
    mocks.useCamerasOverride = () => ({
      cameras: [cam1],
      selectedCameraId: 'cam-1',
      selectedCamera: cam1,
      isLoading: false,
      error: null,
      toggleLoadingMap: {},
      loadCameras,
      selectCamera: vi.fn(),
      toggleCamera: vi.fn(),
    });
    const zoneA = makeZone({ id: 'z-1', name: 'Ban công' });
    const zoneB = makeZone({ id: 'z-2', name: 'Cổng chính' });
    mocks.zones.zones = [zoneA, zoneB];
    mocks.zones.save = vi.fn().mockResolvedValue(zoneA);
    mocks.zones.remove = vi.fn();

    await act(async () => {
      root.render(<ZonesView user={{ id: 'u1', role: 'ADMIN' } as CurrentUser} />);
    });

    // Click zoneA in ZoneList, then click Sửa
    const listBtns = () =>
      Array.from(host.querySelectorAll<HTMLButtonElement>('aside button')).filter(
        (b) => b.textContent?.includes('Ban công') || b.textContent?.includes('Cổng chính'),
      );
    await act(async () => {
      listBtns()[0]?.click();
    });
    const editBtn = Array.from(host.querySelectorAll<HTMLButtonElement>('aside button')).find(
      (b) => b.textContent === 'Sửa',
    );
    await act(async () => {
      editBtn?.click();
    });
    expect(host.querySelector('form')).not.toBeNull();

    // Selecting zoneB while draft is open prompts window.confirm
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValueOnce(false);
    await act(async () => {
      listBtns()[1]?.click();
    });
    expect(host.querySelector('form')).not.toBeNull();

    // Undo a point via ZonePolygonEditor -> saves or tests onChange, restore via confirm
    const form = host.querySelector('form') as HTMLFormElement;
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(mocks.zones.save).toHaveBeenCalledTimes(1);

    // Reopen edit, open DeleteZoneDialog, cancel, then confirm fail + confirm success
    const editAgain = Array.from(host.querySelectorAll<HTMLButtonElement>('aside button')).find(
      (b) => b.textContent === 'Sửa',
    );
    await act(async () => {
      editAgain?.click();
    });
    const openDeleteBtn = Array.from(host.querySelectorAll<HTMLButtonElement>('form button')).find(
      (b) => b.textContent?.includes('Xóa vùng'),
    );
    await act(async () => {
      openDeleteBtn?.click();
    });
    expect(host.querySelector('[role="dialog"]')).not.toBeNull();

    const keepBtn = Array.from(
      host.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
    ).find((b) => b.textContent?.includes('Giữ lại'));
    await act(async () => {
      keepBtn?.click();
    });
    expect(host.querySelector('[role="dialog"]')).toBeNull();

    // Confirm delete error (Error & non-Error), then success
    await act(async () => {
      openDeleteBtn?.click();
    });
    vi.mocked(mocks.zones.remove).mockRejectedValueOnce(new Error('Delete error'));
    const confirmDeleteBtn = () =>
      Array.from(host.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')).find((b) =>
        b.textContent?.includes('Xóa vùng'),
      );
    await act(async () => {
      confirmDeleteBtn()?.click();
    });
    expect(host.textContent).toContain('Delete error');

    vi.mocked(mocks.zones.remove).mockRejectedValueOnce('raw');
    await act(async () => {
      confirmDeleteBtn()?.click();
    });
    expect(host.textContent).toContain('Không thể xóa vùng.');

    vi.mocked(mocks.zones.remove).mockResolvedValueOnce(undefined);
    await act(async () => {
      confirmDeleteBtn()?.click();
    });
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(loadCameras).toHaveBeenCalled();

    confirmSpy.mockRestore();
  });
});
