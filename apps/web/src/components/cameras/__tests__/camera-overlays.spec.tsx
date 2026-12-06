// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CameraZone } from '@/lib/cameras-client';

const mockSignals = vi.fn();

vi.mock('../live/CameraSignals', () => ({
  useCameraSignals: (...args: unknown[]) => mockSignals(...args),
}));

vi.mock('../debug/PersonBoxLayer', () => ({
  PersonBoxLayer: ({
    person,
    kind = 'person',
    height,
    showFootpoint,
  }: {
    person: { id?: string; label?: string };
    kind?: string;
    height?: number;
    showFootpoint: boolean;
  }) => (
    <g
      data-testid="mock-person-box"
      data-id={person.id ?? ''}
      data-kind={kind}
      data-height={String(height ?? '')}
      data-footpoint={String(showFootpoint)}
    />
  ),
}));

import { CameraAnnotations } from '../CameraAnnotations';
import { CameraDebugToolbar } from '../CameraDebugToolbar';
import { ZonePolygonLayer } from '../debug/ZonePolygonLayer';

describe('Camera overlay components', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('CameraAnnotations renders people, incident boxes, deduplicated alerts, and empty state', async () => {
    Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
      value: true,
      configurable: true,
    });
    const host = document.createElement('div');
    const root = createRoot(host);

    try {
      mockSignals.mockReturnValue({ alerts: [], boxes: [] });
      await act(async () =>
        root.render(
          <CameraAnnotations cameraId="cam-1" people={[]} height={562.5}>
            <g data-testid="child-layer" />
          </CameraAnnotations>,
        ),
      );
      expect(host.querySelector('[data-testid="child-layer"]')).not.toBeNull();
      expect(host.querySelector('[aria-label="Cảnh báo camera"]')).toBeNull();

      mockSignals.mockReturnValue({
        alerts: [{ id: 'a1', kind: 'stranger', title: 'Người lạ' }],
        boxes: [],
      });
      await act(async () =>
        root.render(<CameraAnnotations cameraId="cam-1" people={[]} height={562.5} />),
      );
      expect(host.querySelector('[role="status"]')?.textContent).toContain('Người lạ');

      mockSignals.mockReturnValue({
        alerts: [
          { id: 'a2', kind: 'fall', title: 'Phát hiện té ngã' },
          { id: 'a3', kind: 'fall', title: 'Phát hiện té ngã' },
          { id: 'a4', kind: 'fire', title: 'Phát hiện lửa' },
        ],
        boxes: [{ x: 0.2, y: 0.2, width: 0.3, height: 0.4, confidence: 0.88, label: 'fall' }],
      });
      await act(async () =>
        root.render(
          <CameraAnnotations
            cameraId="cam-1"
            clockOffsetMs={150}
            showFootpoint
            height={562.5}
            people={[
              { id: 'p1', x: 0.1, y: 0.1, width: 0.2, height: 0.5, confidence: 0.91 },
              { x: 0.5, y: 0.1, width: 0.2, height: 0.5, confidence: 0.85 },
            ]}
          />,
        ),
      );

      expect(host.querySelectorAll('[data-testid="mock-person-box"]')).toHaveLength(3);
      const alertBanner = host.querySelector('[role="alert"]');
      expect(alertBanner?.querySelector('[data-signal="person"]')?.textContent).toBe('person · 2');
      expect(alertBanner?.querySelectorAll('[data-signal="fall"]')).toHaveLength(1);
      expect(alertBanner?.querySelector('[data-signal="fire"]')?.textContent).toBe('Phát hiện lửa');
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('CameraDebugToolbar hides secondary toggles when off and triggers callbacks when on', async () => {
    const host = document.createElement('div');
    const root = createRoot(host);
    const onToggleDebug = vi.fn();
    const onTogglePerson = vi.fn();
    const onToggleZone = vi.fn();

    try {
      await act(async () =>
        root.render(
          <CameraDebugToolbar
            debugEnabled={false}
            showPerson={false}
            showZone={false}
            onToggleDebug={onToggleDebug}
            onTogglePerson={onTogglePerson}
            onToggleZone={onToggleZone}
          />,
        ),
      );
      expect(host.querySelectorAll('button')).toHaveLength(1);
      expect(host.textContent).toContain('Debug View: TẮT');

      await act(async () => {
        host.querySelector('button')?.click();
      });
      expect(onToggleDebug).toHaveBeenCalledOnce();

      await act(async () =>
        root.render(
          <CameraDebugToolbar
            debugEnabled
            showPerson
            showZone={false}
            onToggleDebug={onToggleDebug}
            onTogglePerson={onTogglePerson}
            onToggleZone={onToggleZone}
          />,
        ),
      );
      const buttons = host.querySelectorAll('button');
      expect(buttons).toHaveLength(3);
      expect(buttons[0].textContent).toContain('Debug View: BẬT');
      expect(buttons[1].textContent).toContain('Person boundary: ON');
      expect(buttons[2].textContent).toContain('Zone boundary: OFF');

      await act(async () => {
        buttons[1].click();
        buttons[2].click();
      });
      expect(onTogglePerson).toHaveBeenCalledOnce();
      expect(onToggleZone).toHaveBeenCalledOnce();

      await act(async () =>
        root.render(
          <CameraDebugToolbar
            debugEnabled
            showPerson={false}
            showZone
            onToggleDebug={onToggleDebug}
            onTogglePerson={onTogglePerson}
            onToggleZone={onToggleZone}
          />,
        ),
      );
      expect(host.textContent).toContain('Person boundary: OFF');
      expect(host.textContent).toContain('Zone boundary: ON');
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('ZonePolygonLayer renders RESTRICTED, REST_AREA, default, and active zone styles', async () => {
    const host = document.createElement('div');
    const root = createRoot(host);

    const zones = [
      {
        id: 'z1',
        cameraId: 'cam-1',
        name: 'Cửa chính',
        slug: 'cua_chinh',
        zoneType: 'RESTRICTED',
        polygon: [
          [0.1, 0.1],
          [0.4, 0.1],
          [0.4, 0.4],
          [0.1, 0.4],
        ],
        minDwellSeconds: 0,
        isEnabled: true,
        activeSchedule: null,
        color: '#ef4444',
      },
      {
        id: 'z2',
        cameraId: 'cam-1',
        name: 'Giường ngủ',
        slug: 'giuong_ngu',
        zoneType: 'REST_AREA',
        polygon: [
          [0.5, 0.2],
          [0.9, 0.2],
          [0.9, 0.8],
        ],
        minDwellSeconds: 0,
        isEnabled: true,
        activeSchedule: null,
        color: '#06b6d4',
      },
      {
        id: 'z3',
        cameraId: 'cam-1',
        name: 'Khu chung',
        slug: 'khu_chung',
        zoneType: 'MONITORED' as CameraZone['zoneType'],
        polygon: [
          [0.0, 0.5],
          [0.3, 0.5],
          [0.3, 0.9],
        ],
        minDwellSeconds: 0,
        isEnabled: true,
        activeSchedule: null,
        color: '#10b981',
      },
    ] as unknown as CameraZone[];

    try {
      await act(async () =>
        root.render(
          <svg viewBox="0 0 1000 500">
            <ZonePolygonLayer
              zones={zones}
              activeZoneSlugs={new Set(['cua_chinh'])}
              width={1000}
              height={500}
            />
          </svg>,
        ),
      );

      const polygons = host.querySelectorAll('polygon');
      expect(polygons).toHaveLength(3);
      expect(polygons[0].getAttribute('stroke')).toBe('#f43f5e');
      expect(polygons[0].getAttribute('stroke-dasharray')).toBe('none');
      expect(polygons[1].getAttribute('stroke')).toBe('#06b6d4');
      expect(polygons[1].getAttribute('stroke-dasharray')).toBe('6 3');
      expect(polygons[2].getAttribute('stroke')).toBe('#10b981');

      const texts = Array.from(host.querySelectorAll('text')).map((t) => t.textContent);
      expect(texts).toEqual(['🔥 Cửa chính', 'Giường ngủ', 'Khu chung']);

      await act(async () =>
        root.render(
          <svg>
            <ZonePolygonLayer zones={[zones[0]]} activeZoneSlugs={new Set()} />
          </svg>,
        ),
      );
      expect(host.querySelector('polygon')?.getAttribute('stroke')).toBe('#ef4444');
    } finally {
      await act(async () => root.unmount());
    }
  });
});
