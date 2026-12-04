// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { fetchCameras } from '@/lib/cameras-client';
import type { Camera } from '@/types';
import { useCameras, type UseCamerasReturn } from './useCameras';

vi.mock('@/lib/cameras-client', () => ({ fetchCameras: vi.fn() }));
const load = vi.mocked(fetchCameras);
const roots: ReturnType<typeof createRoot>[] = [];
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });

function view() {
  const host = document.createElement('div');
  const root = createRoot(host);
  roots.push(root);
  let state: UseCamerasReturn;
  function Probe({ userId }: { userId: string }) {
    const options = { userId };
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
