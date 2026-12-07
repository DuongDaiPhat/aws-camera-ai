// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Zone } from '@/types';
import { createZone, deleteZone, fetchZones, updateZone } from '@/lib/zones-client';
import { useZones } from './useZones';

vi.mock('@/lib/zones-client', () => ({
  fetchZones: vi.fn(),
  createZone: vi.fn(),
  updateZone: vi.fn(),
  deleteZone: vi.fn(),
}));

const makeZone = (id: string, name: string): Zone => ({
  id,
  cameraId: 'cam-1',
  name,
  slug: id,
  zoneType: 'RESTRICTED',
  polygon: [
    [0.1, 0.1],
    [0.8, 0.1],
    [0.5, 0.9],
  ],
  minDwellSeconds: 2,
  activeFrom: null,
  activeTo: null,
  isEnabled: true,
});

describe('useZones', () => {
  let host: HTMLDivElement;
  let root: Root;
  let latest: ReturnType<typeof useZones>;

  function Harness({ cameraId }: { cameraId: string | null }) {
    latest = useZones(cameraId);
    return null;
  }

  beforeEach(() => {
    vi.clearAllMocks();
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

  it('clears zones when cameraId is null and rejects add()', async () => {
    await act(async () => {
      root.render(<Harness cameraId={null} />);
    });

    expect(fetchZones).not.toHaveBeenCalled();
    expect(latest.zones).toEqual([]);
    expect(latest.isLoading).toBe(false);
    expect(latest.error).toBeNull();

    await expect(
      latest.add({
        name: 'Bếp',
        slug: 'bep',
        zoneType: 'RESTRICTED',
        minDwellSeconds: 2,
        polygon: [
          [0.1, 0.1],
          [0.8, 0.1],
          [0.5, 0.9],
        ],
      }),
    ).rejects.toThrow('Chưa chọn camera.');
  });

  it('loads zones and supports sorted add, save, and remove', async () => {
    const beta = makeZone('z-b', 'Zeta');
    const alpha = makeZone('z-a', 'Alpha');
    vi.mocked(fetchZones).mockResolvedValueOnce([beta]);
    vi.mocked(createZone).mockResolvedValueOnce(alpha);
    const updatedAlpha = { ...alpha, isEnabled: false };
    vi.mocked(updateZone).mockResolvedValueOnce(updatedAlpha);
    vi.mocked(deleteZone).mockResolvedValueOnce(undefined);

    await act(async () => {
      root.render(<Harness cameraId="cam-1" />);
    });

    expect(latest.zones).toEqual([beta]);
    expect(latest.isLoading).toBe(false);

    await act(async () => {
      await latest.add({
        name: 'Alpha',
        slug: 'z-a',
        zoneType: 'RESTRICTED',
        minDwellSeconds: 2,
        polygon: alpha.polygon,
      });
    });
    expect(latest.zones.map((z) => z.id)).toEqual(['z-a', 'z-b']);

    await act(async () => {
      await latest.save('z-a', { isEnabled: false });
    });
    expect(latest.zones).toEqual([updatedAlpha, beta]);

    await act(async () => {
      await latest.remove('z-a');
    });
    expect(latest.zones).toEqual([beta]);
  });

  it('sets Error and fallback error messages on load failure and ignores stale responses', async () => {
    vi.mocked(fetchZones).mockRejectedValueOnce(new Error('Network down'));
    await act(async () => {
      root.render(<Harness cameraId="cam-1" />);
    });
    expect(latest.error).toBe('Network down');

    vi.mocked(fetchZones).mockRejectedValueOnce('unknown-failure');
    await act(async () => {
      await latest.reload();
    });
    expect(latest.error).toBe('Không thể tải danh sách vùng.');

    let resolveFirst!: (zones: Zone[]) => void;
    let resolveSecond!: (zones: Zone[]) => void;
    vi.mocked(fetchZones)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = resolve;
          }),
      );

    await act(async () => {
      root.render(<Harness cameraId="cam-2" />);
    });
    await act(async () => {
      root.render(<Harness cameraId="cam-3" />);
    });

    const freshZone = makeZone('z-3', 'Fresh');
    await act(async () => {
      resolveSecond([freshZone]);
    });
    await act(async () => {
      resolveFirst([makeZone('z-2', 'Stale')]);
    });
    expect(latest.zones).toEqual([freshZone]);

    let rejectFirst!: (reason?: unknown) => void;
    vi.mocked(fetchZones).mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectFirst = reject;
        }),
    );
    await act(async () => {
      void latest.reload();
    });
    vi.mocked(fetchZones).mockResolvedValueOnce([freshZone]);
    await act(async () => {
      await latest.reload();
    });
    await act(async () => {
      rejectFirst(new Error('Should be ignored'));
    });
    expect(latest.error).toBeNull();
    expect(latest.zones).toEqual([freshZone]);
  });
});
