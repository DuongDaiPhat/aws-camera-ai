// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { fetchCameraSnapshot } from '@/lib/cameras-client';
import type { CameraPreview } from '@/types';
import { getSnapshotTransition, useCameraSnapshot } from './useCameraSnapshot';

vi.mock('@/lib/cameras-client', () => ({ fetchCameraSnapshot: vi.fn() }));

describe('getSnapshotTransition', () => {
  it('giữ snapshot hiện tại khi bắt đầu vẽ trên cùng camera', () => {
    expect(getSnapshotTransition('camera-1', 'camera-1', true)).toEqual({
      shouldClear: false,
      shouldReload: false,
    });
  });

  it('tải lại snapshot khi kết thúc chỉnh sửa', () => {
    expect(getSnapshotTransition('camera-1', 'camera-1', false)).toEqual({
      shouldClear: false,
      shouldReload: true,
    });
  });

  it('xóa snapshot cũ khi chuyển camera', () => {
    expect(getSnapshotTransition('camera-1', 'camera-2', true)).toEqual({
      shouldClear: true,
      shouldReload: false,
    });
  });
});

it('refreshes on schedule and cancels the scheduled refresh when drawing freezes the snapshot', async () => {
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
    value: true,
    configurable: true,
  });
  vi.useFakeTimers();
  const fetchSnapshot = vi.mocked(fetchCameraSnapshot);
  const initial: CameraPreview = {
    cameraId: 'camera-one',
    url: 'https://camera.example/first.jpg',
    width: 640,
    height: 480,
    capturedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 35_000).toISOString(),
  };
  const refreshed: CameraPreview = {
    ...initial,
    url: 'https://camera.example/second.jpg',
    expiresAt: new Date(Date.now() + 40_000).toISOString(),
  };
  fetchSnapshot.mockResolvedValueOnce(initial).mockResolvedValueOnce(refreshed);
  const root = createRoot(document.createElement('div'));
  let state!: ReturnType<typeof useCameraSnapshot>;
  function Snapshot({ frozen }: { frozen: boolean }) {
    state = useCameraSnapshot('camera-one', frozen, 10_000);
    return null;
  }
  try {
    await act(async () => root.render(createElement(Snapshot, { frozen: false })));
    expect(state.preview).toEqual(initial);
    await act(async () => vi.advanceTimersByTimeAsync(4_999));
    expect(fetchSnapshot).toHaveBeenCalledTimes(1);
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(fetchSnapshot).toHaveBeenNthCalledWith(2, 'camera-one');
    expect(state.preview).toEqual(refreshed);
    await act(async () => root.render(createElement(Snapshot, { frozen: true })));
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(fetchSnapshot).toHaveBeenCalledTimes(2);
    expect(state.preview).toEqual(refreshed);
  } finally {
    await act(async () => root.unmount());
    vi.useRealTimers();
    fetchSnapshot.mockReset();
  }
});
