// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { ApiError } from '@/lib/api-client';
import { forgetCameraRead } from '@/components/cameras/live/use-camera-debug-stream';
import { fetchCameras, updateCameraState } from '@/lib/cameras-client';
import type { Camera } from '@/types';
import {
  clearCameraListCache,
  useCameras,
  useLiveCameraCount,
  type UseCamerasReturn,
} from './useCameras';

vi.mock('@/lib/cameras-client', () => ({ fetchCameras: vi.fn(), updateCameraState: vi.fn() }));
vi.mock('@/components/cameras/live/use-camera-debug-stream', () => ({ forgetCameraRead: vi.fn() }));
const load = vi.mocked(fetchCameras);
const update = vi.mocked(updateCameraState);
const roots: ReturnType<typeof createRoot>[] = [];
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });

function view(active = true) {
  const host = document.createElement('div');
  const root = createRoot(host);
  roots.push(root);
  let state: UseCamerasReturn;
  function Probe({ userId }: { userId: string }) {
    const options = { userId, active };
    state = useCameras(undefined, options);
    return null;
  }
  return {
    render: (userId: string) => act(async () => root.render(<Probe userId={userId} />)),
    state: () => state,
  };
}

afterEach(async () => {
  await act(async () => roots.splice(0).forEach((root) => root.unmount()));
  vi.restoreAllMocks();
  vi.useRealTimers();
  load.mockReset();
  update.mockReset();
  vi.mocked(forgetCameraRead).mockClear();
  clearCameraListCache();
});

it('shares a successful camera toggle with current and newly mounted views for the same account', async () => {
  const enabled = { id: 'camera-one', isEnabled: true, runtimeStatus: 'ONLINE' } as Camera;
  const disabled = { ...enabled, isEnabled: false, runtimeStatus: 'DISABLED' } as Camera;
  const untouched = { id: 'camera-two', isEnabled: true } as Camera;
  load.mockResolvedValue([enabled, untouched]);
  update.mockResolvedValue(disabled);
  const current = view();
  const peer = view(false);
  const other = view(false);
  await current.render('owner');
  await peer.render('owner');
  await other.render('other');
  await act(async () => {
    expect(await current.state().toggleCamera(enabled.id)).toBe(true);
  });
  expect(update).toHaveBeenCalledWith(enabled.id, false);
  expect(forgetCameraRead).toHaveBeenCalledWith(enabled.id);
  expect(current.state().selectedCamera).toEqual(disabled);
  expect(peer.state().cameras).toEqual([disabled, untouched]);
  expect(other.state().cameras).toEqual([]);
  const newView = view(false);
  await newView.render('owner');
  expect(newView.state().cameras).toEqual([disabled, untouched]);
});

it('rolls back the optimistic state and clears the per-camera pending flag after rejection', async () => {
  const camera = { id: 'camera-one', isEnabled: false, runtimeStatus: 'DISABLED' } as Camera;
  const untouched = { id: 'camera-two', isEnabled: true } as Camera;
  load.mockResolvedValue([camera, untouched]);
  let reject!: (reason: Error) => void;
  update.mockReturnValue(
    new Promise((_, rejectUpdate) => {
      reject = rejectUpdate;
    }),
  );
  const current = view();
  await current.render('owner');
  expect(await current.state().toggleCamera('missing')).toBe(false);
  expect(update).not.toHaveBeenCalled();
  let result!: Promise<boolean>;
  await act(async () => {
    result = current.state().toggleCamera(camera.id, true);
  });
  expect(current.state().selectedCamera).toMatchObject({
    isEnabled: true,
    runtimeStatus: 'STARTING',
  });
  expect(current.state().toggleLoadingMap).toEqual({ [camera.id]: true });
  await act(async () => {
    reject(new Error('Camera is offline'));
    expect(await result).toBe(false);
  });
  expect(current.state()).toMatchObject({
    cameras: [camera, untouched],
    error: 'Camera is offline',
  });
  expect(current.state().toggleLoadingMap).toEqual({});
});

it.each([401, 403])('evicts the current account cache after HTTP %i', async (status) => {
  const camera = { id: 'private-camera', isEnabled: true } as Camera;
  load
    .mockResolvedValueOnce([camera])
    .mockRejectedValueOnce(new ApiError(status, 'DENIED', 'Access denied'));
  const current = view();
  await current.render('owner');
  expect(current.state().cameras).toEqual([camera]);
  await act(async () => current.state().loadCameras());
  expect(current.state()).toMatchObject({
    cameras: [],
    selectedCamera: null,
    isLoading: false,
    error: 'Access denied',
  });
  const newView = view(false);
  await newView.render('owner');
  expect(newView.state().cameras).toEqual([]);
});

it('publishes fresh camera counts only to subscribers for the same account', async () => {
  const root = createRoot(document.createElement('div'));
  roots.push(root);
  let count: number | undefined;
  function Count({ scope }: { scope: string }) {
    count = useLiveCameraCount(8, scope);
    return null;
  }
  await act(async () => root.render(<Count scope="owner" />));
  expect(count).toBe(8);
  const current = view();
  load.mockResolvedValue([{ id: 'camera-one', isEnabled: true } as Camera]);
  await current.render('other');
  expect(count).toBe(8);
  await current.render('owner');
  expect(count).toBe(1);
  await act(async () => root.render(<Count scope="another" />));
  expect(count).toBe(8);
});

it('renders the same account cache immediately but never exposes it to another account', async () => {
  const camera = { id: 'own-camera' } as Camera;
  load.mockResolvedValueOnce([camera]).mockImplementation(() => new Promise(() => {}));
  await view().render('cache-owner');
  const next = view();
  await next.render('cache-owner');
  expect(next.state()).toMatchObject({ cameras: [camera], isLoading: false });
  await next.render('another-account');
  expect(next.state()).toMatchObject({ cameras: [], isLoading: true });
});

it('polls every five seconds, pauses in the background and refreshes on return', async () => {
  vi.useFakeTimers();
  let hidden = false;
  vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
  load.mockResolvedValue([]);
  await view().render('visibility-owner');
  await act(async () => vi.advanceTimersByTimeAsync(4999));
  expect(load).toHaveBeenCalledTimes(1);
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(load).toHaveBeenCalledTimes(2);
  hidden = true;
  document.dispatchEvent(new Event('visibilitychange'));
  await act(async () => vi.advanceTimersByTimeAsync(5000));
  expect(load).toHaveBeenCalledTimes(2);
  hidden = false;
  await act(async () => document.dispatchEvent(new Event('visibilitychange')));
  expect(load).toHaveBeenCalledTimes(3);
});
