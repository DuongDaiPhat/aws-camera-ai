// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ZonePoint } from '@/lib/zone-geometry';
import type { CameraPreview, Zone } from '@/types';
import { CameraZonePreview } from './CameraZonePreview';

function makePointerEvent(
  type: string,
  coords: { clientX: number; clientY: number; pointerId?: number },
) {
  const EventCtor = typeof PointerEvent !== 'undefined' ? PointerEvent : MouseEvent;
  const event = new EventCtor(type, {
    bubbles: true,
    cancelable: true,
    clientX: coords.clientX,
    clientY: coords.clientY,
  });
  Object.defineProperty(event, 'pointerId', { value: coords.pointerId ?? 7 });
  return event;
}

const makeZone = (overrides: Partial<Zone>): Zone => ({
  id: 'z-1',
  cameraId: 'cam-1',
  name: 'Cổng chính',
  slug: 'cong_chinh',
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

describe('CameraZonePreview', () => {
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

  it('renders zones, handles zone selection and SVG point drawing when canDraw is true', async () => {
    const preview: CameraPreview = {
      cameraId: 'cam-1',
      url: 'https://example.test/frame.jpg',
      expiresAt: '2026-01-01T01:00:00Z',
      width: 1920,
      height: 1080,
      capturedAt: '2026-01-01T00:00:00Z',
    };
    const zones: Zone[] = [
      makeZone({ id: 'z-1', name: 'Vùng A', zoneType: 'RESTRICTED', isEnabled: true }),
      makeZone({ id: 'z-2', name: 'Vùng B', zoneType: 'REST_AREA', isEnabled: false }),
      makeZone({ id: 'z-3', name: 'Vùng C', zoneType: 'NORMAL', polygon: [] }),
    ];
    const onSelectZone = vi.fn();
    const onAddPoint = vi.fn();
    const draft2: ZonePoint[] = [
      [0.2, 0.2],
      [0.4, 0.4],
    ];

    await act(async () => {
      root.render(
        <CameraZonePreview
          preview={preview}
          zones={zones}
          selectedZoneId="z-1"
          draft={draft2}
          canDraw={true}
          onSelectZone={onSelectZone}
          onAddPoint={onAddPoint}
          onMovePoint={vi.fn()}
        />,
      );
    });

    const img = host.querySelector('img') as HTMLImageElement;
    expect(img.getAttribute('src')).toBe(preview.url);
    expect(host.textContent).toContain('Vùng A');
    expect(host.textContent).toContain('Vùng B · Đã tắt');
    expect(host.querySelectorAll('polyline')).toHaveLength(1);

    const svg = host.querySelector('svg') as SVGSVGElement;
    vi.spyOn(svg, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      width: 200,
      height: 100,
      right: 200,
      bottom: 100,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    await act(async () => {
      svg.dispatchEvent(makePointerEvent('pointerdown', { clientX: 50, clientY: 25 }));
    });
    expect(onAddPoint).toHaveBeenCalledWith([0.25, 0.25]);

    // Click existing zone <g> selects zone without triggering onAddPoint
    const firstZoneGroup = svg.querySelectorAll('g')[0] as SVGGElement;
    await act(async () => {
      firstZoneGroup.dispatchEvent(makePointerEvent('pointerdown', { clientX: 10, clientY: 10 }));
    });
    expect(onSelectZone).toHaveBeenCalledWith('z-1');
    expect(onAddPoint).toHaveBeenCalledTimes(1);
  });

  it('ignores SVG pointerdown when canDraw is false and handles vertex drag', async () => {
    const onAddPoint = vi.fn();
    const onMovePoint = vi.fn();
    const preview: CameraPreview = {
      cameraId: 'cam-1',
      url: 'https://example.test/frame2.jpg',
      expiresAt: '2026-01-01T01:00:00Z',
      width: null as unknown as number,
      height: null as unknown as number,
      capturedAt: '2026-01-01T00:00:00Z',
    };
    const draft3: ZonePoint[] = [
      [0.1, 0.1],
      [0.8, 0.1],
      [0.5, 0.8],
    ];

    await act(async () => {
      root.render(
        <CameraZonePreview
          preview={preview}
          zones={[]}
          selectedZoneId={null}
          draft={draft3}
          canDraw={false}
          onSelectZone={vi.fn()}
          onAddPoint={onAddPoint}
          onMovePoint={onMovePoint}
        />,
      );
    });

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
      svg.dispatchEvent(makePointerEvent('pointerdown', { clientX: 50, clientY: 50 }));
    });
    expect(onAddPoint).not.toHaveBeenCalled();

    const circle = host.querySelector('circle') as SVGCircleElement;
    let captured = false;
    const setPointerCapture = vi.fn(() => {
      captured = true;
    });
    const hasPointerCapture = vi.fn(() => captured);
    const releasePointerCapture = vi.fn(() => {
      captured = false;
    });
    Object.assign(circle, { setPointerCapture, hasPointerCapture, releasePointerCapture });
    if (!circle.ownerSVGElement) {
      Object.defineProperty(circle, 'ownerSVGElement', { value: svg, configurable: true });
    }

    await act(async () => {
      circle.dispatchEvent(makePointerEvent('pointermove', { clientX: 60, clientY: 70 }));
    });
    expect(onMovePoint).not.toHaveBeenCalled();

    await act(async () => {
      circle.dispatchEvent(makePointerEvent('pointerdown', { clientX: 10, clientY: 10 }));
      circle.dispatchEvent(makePointerEvent('pointermove', { clientX: 120, clientY: -10 }));
      circle.dispatchEvent(makePointerEvent('pointerup', { clientX: 120, clientY: -10 }));
    });

    expect(setPointerCapture).toHaveBeenCalledWith(7);
    expect(onMovePoint).toHaveBeenCalledWith(0, [1, 0]);
    expect(releasePointerCapture).toHaveBeenCalledWith(7);
  });
});
