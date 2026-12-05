// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { beforeEach, afterEach, it, expect, vi } from 'vitest';
import type { Camera } from '@/types';
import { DashboardOverview } from './DashboardOverview';
import { fetchCameraDebugStream } from '@/lib/cameras-client';
vi.mock('@/lib/cameras-client', () => ({
  fetchCameraDebugStream: vi.fn(async () => ({ streamUrl: '/ready-stream' })),
  fetchCameraSnapshot: vi.fn(async (cameraId) => ({ cameraId, url: '/snapshot.jpg' })),
}));
const cameras = Array.from(
  { length: 9 },
  (_, i) =>
    ({
      id: `c${i + 1}`,
      name: `Camera ${i + 1}`,
      isEnabled: true,
      runtimeStatus: 'OFFLINE',
    }) as Camera,
);
let loadingCameras = false;
vi.mock('@/hooks/useCameras', () => ({
  useCameras: () => ({
    cameras,
    selectedCamera: cameras[0],
    selectCamera: vi.fn(),
    isLoading: loadingCameras,
    error: null,
    loadCameras: vi.fn(),
    toggleCamera: vi.fn(),
    toggleLoadingMap: {},
  }),
}));

let root: Root, host: HTMLDivElement;
beforeEach(() => {
  loadingCameras = false;
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
    value: true,
    configurable: true,
  });
  localStorage.clear();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});
const tiles = () => host.querySelectorAll('article[id^="live-"]');
it('retains the camera grid while refreshing a list with enabled cameras', async () => {
  const render = () =>
    act(async () => root.render(<DashboardOverview isAdmin onNavigate={() => {}} />));
  await render();
  const firstTile = tiles()[0];
  expect(firstTile?.id).toBe('live-c1');

  loadingCameras = true;
  await render();
  expect(tiles()[0]).toBe(firstTile);
  expect(host.textContent).not.toContain('Đang tải camera…');
});

it.each([1, 4])(
  'keeps %i live cameras warm without polling while away and releases them after 25 seconds',
  async (count) => {
    vi.useFakeTimers();
    vi.mocked(fetchCameraDebugStream).mockClear();
    const original = cameras.slice(0, count);
    cameras.splice(
      0,
      count,
      ...original.map((camera) => ({ ...camera, runtimeStatus: 'ONLINE' as const })),
    );
    localStorage.setItem(
      'cameraai.dashboard.camera-layout.warm',
      JSON.stringify({ version: 1, layout: String(count), custom: 3 }),
    );
    const render = async (active: boolean) =>
      act(async () =>
        root.render(
          <DashboardOverview userId="warm" isAdmin active={active} onNavigate={() => {}} />,
        ),
      );
    const videos = () => host.querySelectorAll('article[id^="live-"] video');

    try {
      await render(true);
      await act(async () => vi.advanceTimersByTimeAsync(999));
      expect(fetchCameraDebugStream).toHaveBeenCalledTimes(count * 8);
      const initialVideos = Array.from(videos());
      expect(initialVideos).toHaveLength(count);
      await render(false);
      expect(tiles()[0]!.closest('[hidden]')).not.toBeNull();
      const requestsWhileLeaving = vi.mocked(fetchCameraDebugStream).mock.calls.length;
      await act(async () => vi.advanceTimersByTimeAsync(10_000));
      expect(fetchCameraDebugStream).toHaveBeenCalledTimes(requestsWhileLeaving);
      expect(Array.from(videos())).toEqual(initialVideos);

      await render(true);
      Array.from(videos()).forEach((video, index) => expect(video).toBe(initialVideos[index]));
      expect(vi.mocked(fetchCameraDebugStream).mock.calls.length).toBeGreaterThan(
        requestsWhileLeaving,
      );

      await render(false);
      await act(async () => vi.advanceTimersByTimeAsync(25_000));
      expect(videos()).toHaveLength(0);

      // The old receivers closed, but the recent read URLs can start new ones
      // while the fresh debug requests are still in flight.
      const fetchDebug = vi.mocked(fetchCameraDebugStream);
      const fetchImplementation = fetchDebug.getMockImplementation()!;
      fetchDebug.mockImplementation(() => new Promise(() => {}));
      try {
        await render(true);
        expect(videos()).toHaveLength(count);
        expect(videos()[0]).not.toBe(initialVideos[0]);
        await render(false);
        await act(async () => vi.advanceTimersByTimeAsync(30_000));
        await render(true);
        expect(videos()).toHaveLength(0);
      } finally {
        fetchDebug.mockImplementation(fetchImplementation);
      }
    } finally {
      cameras.splice(0, count, ...original);
      vi.useRealTimers();
    }
  },
);

it('uses saved area order for all layouts, paging and custom counts', async () => {
  localStorage.setItem('cameraai.dashboard.camera-order.a', JSON.stringify(['c9', 'c3']));
  await act(async () =>
    root.render(<DashboardOverview userId="a" isAdmin onNavigate={() => {}} />),
  );
  expect(tiles()).toHaveLength(2);
  expect(tiles()[0]!.id).toBe('live-c9');
  expect(tiles()[1]!.id).toBe('live-c3');
  async function selectLayout(value: string) {
    await act(async () =>
      host.querySelector<HTMLButtonElement>('[aria-label="Số camera hiển thị"]')!.click(),
    );
    await act(async () =>
      Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'))
        .find((option) => option.textContent === value)!
        .click(),
    );
  }
  for (const n of [1, 2, 4, 6, 8]) {
    await selectLayout(`${n} camera`);
    expect(tiles()).toHaveLength(n);
    expect(tiles()[0]!.id).toBe('live-c9');
  }
  await act(async () =>
    host.querySelector<HTMLButtonElement>('[aria-label="Lưới camera sau"]')!.click(),
  );
  expect(tiles()).toHaveLength(1);
  await selectLayout('Tùy chỉnh');
  expect(tiles()).toHaveLength(3);
  expect(host.textContent).not.toContain('Đang xem');
  expect(host.textContent).not.toContain('Camera của bạn');
});
it('requests and exits fullscreen on the actual grid element', async () => {
  await act(async () => root.render(<DashboardOverview isAdmin onNavigate={() => {}} />));
  const panel = host.querySelector<HTMLElement>('#camera-monitor')!;
  const request = vi.fn(async () => {});
  panel.requestFullscreen = request;
  await act(async () =>
    host.querySelector<HTMLButtonElement>('[aria-label="Phóng to lưới camera"]')!.click(),
  );
  expect(request).toHaveBeenCalledOnce();
  const exit = vi.fn(async () => {});
  Object.defineProperty(document, 'fullscreenElement', { value: panel, configurable: true });
  document.exitFullscreen = exit;
  await act(async () => document.dispatchEvent(new Event('fullscreenchange')));
  await act(async () =>
    host.querySelector<HTMLButtonElement>('[aria-label="Thu nhỏ lưới camera"]')!.click(),
  );
  expect(exit).toHaveBeenCalledOnce();
  Object.defineProperty(document, 'fullscreenElement', { value: null, configurable: true });
});
it('transitions from grid fullscreen into a single camera tile instead of exiting to the dashboard', async () => {
  await act(async () => root.render(<DashboardOverview isAdmin onNavigate={() => {}} />));
  const panel = host.querySelector<HTMLElement>('#camera-monitor')!;
  const tile = host.querySelector<HTMLElement>('#live-c1')!;
  const stack: HTMLElement[] = [];
  const syncFullscreen = () => {
    Object.defineProperty(document, 'fullscreenElement', {
      value: stack.at(-1) ?? null,
      configurable: true,
    });
    document.dispatchEvent(new Event('fullscreenchange'));
  };
  const requestPanel = vi.fn(async () => {
    stack.push(panel);
    syncFullscreen();
  });
  const requestTile = vi.fn(async () => {
    stack.push(tile);
    syncFullscreen();
  });
  const exit = vi.fn(async () => {
    stack.pop();
    syncFullscreen();
  });
  panel.requestFullscreen = requestPanel;
  tile.requestFullscreen = requestTile;
  document.exitFullscreen = exit;

  try {
    await act(async () =>
      host.querySelector<HTMLButtonElement>('[aria-label="Phóng to lưới camera"]')!.click(),
    );
    expect(requestPanel).toHaveBeenCalledOnce();
    expect(document.fullscreenElement).toBe(panel);

    await act(async () =>
      host.querySelector<HTMLButtonElement>('[aria-label="Phóng to Camera 1"]')!.click(),
    );
    expect(requestTile).toHaveBeenCalledOnce();
    expect(exit).not.toHaveBeenCalled();
    expect(document.fullscreenElement).toBe(tile);

    await act(async () =>
      host.querySelector<HTMLButtonElement>('[aria-label="Thu nhỏ Camera 1"]')!.click(),
    );
    expect(exit).toHaveBeenCalledTimes(1);
    expect(document.fullscreenElement).toBe(panel);

    await act(async () =>
      host.querySelector<HTMLButtonElement>('[aria-label="Thu nhỏ lưới camera"]')!.click(),
    );
    expect(exit).toHaveBeenCalledTimes(2);
    expect(document.fullscreenElement).toBeNull();
  } finally {
    Object.defineProperty(document, 'fullscreenElement', { value: null, configurable: true });
  }
});
it('unwinds nested fullscreen levels when blocked by a critical alert', async () => {
  await act(async () => root.render(<DashboardOverview isAdmin onNavigate={() => {}} />));
  const panel = host.querySelector<HTMLElement>('#camera-monitor')!;
  const tile = host.querySelector<HTMLElement>('#live-c1')!;
  const stack: HTMLElement[] = [panel, tile];
  Object.defineProperty(document, 'fullscreenElement', { value: tile, configurable: true });
  const exit = vi.fn(async () => {
    stack.pop();
    Object.defineProperty(document, 'fullscreenElement', {
      value: stack.at(-1) ?? null,
      configurable: true,
    });
  });
  document.exitFullscreen = exit;

  try {
    await act(async () => root.render(<DashboardOverview isAdmin blocked onNavigate={() => {}} />));
    expect(exit).toHaveBeenCalledTimes(2);
    expect(document.fullscreenElement).toBeNull();
  } finally {
    Object.defineProperty(document, 'fullscreenElement', { value: null, configurable: true });
  }
});
it('falls back to an accessible expanded view when native fullscreen is unavailable', async () => {
  await act(async () => root.render(<DashboardOverview isAdmin onNavigate={() => {}} />));
  host.querySelector<HTMLElement>('#camera-monitor')!.requestFullscreen = vi.fn(async () => {
    throw new Error('unsupported');
  });
  await act(async () =>
    host.querySelector<HTMLButtonElement>('[aria-label="Phóng to lưới camera"]')!.click(),
  );
  expect(
    document.querySelector('[role="dialog"][aria-label="Camera toàn màn hình"]'),
  ).not.toBeNull();
  await act(async () =>
    document.querySelector<HTMLButtonElement>('[aria-label="Phóng to Camera 1"]')!.click(),
  );
  expect(document.querySelectorAll('[role="dialog"] article[id^="live-"]')).toHaveLength(1);
  await act(async () =>
    document.querySelector<HTMLButtonElement>('[aria-label="Thu nhỏ Camera 1"]')!.click(),
  );
  expect(document.querySelectorAll('[role="dialog"] article[id^="live-"]')).toHaveLength(2);
  await act(async () =>
    document.querySelector<HTMLButtonElement>('[aria-label="Đóng camera toàn màn hình"]')!.click(),
  );
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(host.querySelector('#camera-monitor')).not.toBeNull();
});

it('restores fixed and custom layouts after remount and isolates accounts', async () => {
  async function show(userId: string, mountKey: string) {
    await act(async () =>
      root.render(
        <DashboardOverview key={mountKey} userId={userId} isAdmin onNavigate={() => {}} />,
      ),
    );
  }
  async function select(value: string) {
    await act(async () =>
      host.querySelector<HTMLButtonElement>('[aria-label="Số camera hiển thị"]')!.click(),
    );
    await act(async () =>
      Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'))
        .find((option) => option.textContent === value)!
        .click(),
    );
  }
  await show('account-a', 'first');
  await select('1 camera');
  expect(tiles()).toHaveLength(1);
  await show('account-a', 'reload');
  expect(tiles()).toHaveLength(1);
  await select('Tùy chỉnh');
  const input = host.querySelector<HTMLInputElement>('[aria-label="Số camera tùy chỉnh"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '5');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(tiles()).toHaveLength(5);
  await show('account-a', 'reload-custom');
  expect(tiles()).toHaveLength(5);
  expect(host.querySelector<HTMLInputElement>('[aria-label="Số camera tùy chỉnh"]')!.value).toBe(
    '5',
  );
  await show('account-b', 'other');
  expect(tiles()).toHaveLength(2);
  await select('8 camera');
  await show('account-a', 'back');
  expect(tiles()).toHaveLength(5);
  expect(
    JSON.parse(localStorage.getItem('cameraai.dashboard.camera-layout.account-b')!).layout,
  ).toBe('8');
});
it('recovers from invalid preferences without overwriting saved data on first load', async () => {
  const key = 'cameraai.dashboard.camera-layout.bad';
  localStorage.setItem(key, '{bad json');
  await act(async () =>
    root.render(<DashboardOverview userId="bad" isAdmin onNavigate={() => {}} />),
  );
  expect(tiles()).toHaveLength(2);
  expect(localStorage.getItem(key)).toBe('{bad json');
});

it('waits for an actual source even when the API has issued a stream URL', async () => {
  vi.mocked(fetchCameraDebugStream).mockClear();
  const original = cameras[0]!;
  try {
    cameras[0] = { ...original, runtimeStatus: 'STARTING' };
    await act(async () => root.render(<DashboardOverview isAdmin onNavigate={() => {}} />));
    expect(fetchCameraDebugStream).toHaveBeenCalledWith(original.id, expect.any(AbortSignal));
    expect(host.querySelectorAll('video[data-stream-url]')).toHaveLength(0);
    cameras[0] = { ...original, runtimeStatus: 'ONLINE' };
    await act(async () => root.render(<DashboardOverview isAdmin onNavigate={() => {}} />));
    expect(fetchCameraDebugStream).toHaveBeenCalledWith(original.id, expect.any(AbortSignal));
    expect(
      host
        .querySelector<HTMLVideoElement>('video[data-stream-url]')
        ?.getAttribute('data-stream-url'),
    ).toBe('/ready-stream');
  } finally {
    cameras[0] = original;
  }
});

it('adapts a saved layout to available sources without a shortage warning and pins a selection', async () => {
  const removed = cameras.splice(4);
  try {
    localStorage.setItem(
      'cameraai.dashboard.camera-layout.short',
      JSON.stringify({ version: 1, layout: '6', custom: 3 }),
    );
    await act(async () =>
      root.render(<DashboardOverview userId="short" isAdmin onNavigate={() => {}} />),
    );
    expect(tiles()).toHaveLength(4);
    expect(host.textContent).not.toContain('thay vì');
    expect(host.querySelector('[aria-label="Số camera hiển thị"]')?.textContent).toContain(
      '4 camera',
    );
    await act(async () =>
      host.querySelector<HTMLButtonElement>('[aria-label="Chọn camera"]')?.click(),
    );
    const option = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find(
      (item) => item.textContent === 'Camera 4',
    );
    await act(async () => option?.click());
    expect(tiles()[0]?.id).toBe('live-c4');
  } finally {
    cameras.push(...removed);
  }
});

vi.mock('@/components/cameras/CameraLiveStream', () => ({
  CameraLiveStream: ({
    streamUrl,
    onStatusChange,
  }: {
    streamUrl: string;
    onStatusChange?: (status: 'live') => void;
  }) => {
    React.useEffect(() => {
      onStatusChange?.('live');
    }, [streamUrl]);
    return <video data-stream-url={streamUrl} />;
  },
}));
