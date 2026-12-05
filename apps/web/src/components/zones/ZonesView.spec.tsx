// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { clearCameraListCache } from '@/hooks/useCameras';
import { fetchCameras } from '@/lib/cameras-client';
import type { Camera, CurrentUser } from '@/types';
import { ZonesView } from './ZonesView';

vi.mock('@/hooks', async () => ({
  useCameras: (await import('@/hooks/useCameras')).useCameras,
  useCameraSnapshot: () => ({ preview: null, isLoading: false, error: null }),
  useZones: () => ({ zones: [], isLoading: false, error: null }),
}));
vi.mock('@/lib/cameras-client', () => ({ fetchCameras: vi.fn() }));

it('never shows another account’s cached zone cameras while loading the new account', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const root = createRoot(host);
  const camera = (id: string, name: string) =>
    ({
      id,
      name,
      isEnabled: true,
      runtimeStatus: 'ONLINE',
      frigateSync: { status: 'SYNCED' },
    }) as Camera;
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
