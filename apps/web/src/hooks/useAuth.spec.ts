// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { stopAllCameraReaders } from '@/components/cameras/live/camera-reader';
import { clearCameraDebugStreams } from '@/components/cameras/live/use-camera-debug-stream';
import { stopAllWebcamSessions } from '@/components/cameras/source/webcam-session-manager';
import { getCurrentUser, logout } from '@/lib/auth-client';
import { useAuth } from './useAuth';
import { clearCameraListCache } from './useCameras';
import { clearPlaybackCache } from './usePlaybackArchive';

const router = vi.hoisted(() => ({ replace: vi.fn(), refresh: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => router }));
vi.mock('@/lib/auth-client', () => ({ getCurrentUser: vi.fn(), logout: vi.fn() }));
vi.mock('@/components/cameras/live/camera-reader', () => ({ stopAllCameraReaders: vi.fn() }));
vi.mock('@/components/cameras/live/use-camera-debug-stream', () => ({
  clearCameraDebugStreams: vi.fn(),
}));
vi.mock('@/components/cameras/source/webcam-session-manager', () => ({
  stopAllWebcamSessions: vi.fn(),
}));
vi.mock('./useCameras', () => ({ clearCameraListCache: vi.fn() }));
vi.mock('./usePlaybackArchive', () => ({ clearPlaybackCache: vi.fn() }));

it.each(['redirect', 'failure', 'local'] as const)(
  'dọn dẹp dữ liệu camera cục bộ khi đăng xuất với kết quả %s',
  async (outcome) => {
    Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
      value: true,
      configurable: true,
    });
    vi.clearAllMocks();
    vi.mocked(getCurrentUser).mockRejectedValue(new Error('No session'));
    vi.mocked(logout).mockImplementation(async () => {
      if (outcome === 'failure') throw new Error('Token revocation failed');
      return outcome === 'redirect' ? 'redirect' : undefined;
    });
    const root = createRoot(document.createElement('div'));
    let state!: ReturnType<typeof useAuth>;
    function Auth() {
      state = useAuth();
      return null;
    }
    try {
      await act(async () => root.render(createElement(Auth)));
      await act(async () => state.handleLogout());
      expect(logout).toHaveBeenCalledOnce();
      for (const cleanup of [
        stopAllWebcamSessions,
        clearCameraDebugStreams,
        clearCameraListCache,
        clearPlaybackCache,
        stopAllCameraReaders,
      ]) {
        expect(cleanup).toHaveBeenCalledOnce();
        expect(vi.mocked(cleanup).mock.invocationCallOrder[0]).toBeLessThan(
          vi.mocked(logout).mock.invocationCallOrder[0],
        );
      }
      if (outcome !== 'redirect') {
        expect(router.replace).toHaveBeenCalledWith('/login');
        expect(router.refresh).toHaveBeenCalledOnce();
      } else {
        expect(router.replace).not.toHaveBeenCalled();
        expect(router.refresh).not.toHaveBeenCalled();
      }
    } finally {
      await act(async () => root.unmount());
    }
  },
);

it('tải danh tính từ server, làm mới khi hồ sơ thay đổi và bỏ qua lỗi làm mới', async () => {
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
    value: true,
    configurable: true,
  });
  const user = {
    id: 'viewer-1',
    email: 'viewer@example.test',
    fullName: 'Original Name',
    role: 'VIEWER',
    isActive: true,
    createdAt: '2026-12-05T08:00:00Z',
  } as const;
  let resolve!: (value: typeof user) => void;
  vi.mocked(getCurrentUser)
    .mockReset()
    .mockReturnValueOnce(
      new Promise((res) => {
        resolve = res;
      }),
    )
    .mockResolvedValueOnce({ ...user, fullName: 'New Name' })
    .mockRejectedValueOnce(new Error('Profile unavailable'));
  const root = createRoot(document.createElement('div'));
  let state!: ReturnType<typeof useAuth>;
  function Auth() {
    state = useAuth();
    return null;
  }
  try {
    await act(async () => root.render(createElement(Auth)));
    expect(state.isLoading).toBe(true);
    expect(state.user).toBeNull();
    await act(async () => resolve(user));
    expect(state.isLoading).toBe(false);
    expect(state.user).toEqual(user);
    await act(async () => window.dispatchEvent(new Event('camerai-profile-updated')));
    expect(state.user?.fullName).toBe('New Name');
    await act(async () => window.dispatchEvent(new Event('camerai-profile-updated')));
    expect(state.user?.fullName).toBe('New Name');
  } finally {
    await act(async () => root.unmount());
  }
  window.dispatchEvent(new Event('camerai-profile-updated'));
  expect(getCurrentUser).toHaveBeenCalledTimes(3);
});
