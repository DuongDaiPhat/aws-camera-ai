// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Zone } from '@/types';
import { ZoneList } from './ZoneList';

const makeZone = (overrides: Partial<Zone>): Zone => ({
  id: 'z-1',
  cameraId: 'cam-1',
  name: 'Cổng trước',
  slug: 'cong_truoc',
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
  ...overrides,
});

describe('ZoneList', () => {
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

  it('renders empty state when zones list is empty', async () => {
    await act(async () => {
      root.render(<ZoneList zones={[]} selectedId={null} onSelect={vi.fn()} />);
    });

    expect(host.textContent).toContain('Camera này chưa có vùng nào.');
  });

  it('renders zone types, enabled/disabled status, and calls onSelect on click', async () => {
    const zones = [
      makeZone({ id: 'z-1', name: 'Cổng trước', zoneType: 'RESTRICTED', isEnabled: true }),
      makeZone({ id: 'z-2', name: 'Phòng ngủ', zoneType: 'REST_AREA', isEnabled: false }),
      makeZone({ id: 'z-3', name: 'Phòng khách', zoneType: 'NORMAL', isEnabled: true }),
    ];
    const onSelect = vi.fn();

    await act(async () => {
      root.render(<ZoneList zones={zones} selectedId="z-2" onSelect={onSelect} />);
    });

    expect(host.textContent).toContain('Cổng trước');
    expect(host.textContent).toContain('Vùng cấm');
    expect(host.textContent).toContain('Đang bật');
    expect(host.textContent).toContain('Phòng ngủ');
    expect(host.textContent).toContain('Khu nghỉ');
    expect(host.textContent).toContain('Đã tắt');
    expect(host.textContent).toContain('Phòng khách');
    expect(host.textContent).toContain('Vùng thường');

    const buttons = Array.from(host.querySelectorAll('button'));
    expect(buttons).toHaveLength(3);
    expect(buttons[1]?.className).not.toBe(buttons[0]?.className);

    await act(async () => {
      buttons[2]?.click();
    });
    expect(onSelect).toHaveBeenCalledWith(zones[2]);
  });
});
