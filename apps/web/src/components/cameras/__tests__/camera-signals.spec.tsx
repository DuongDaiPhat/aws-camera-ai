// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { EventDetail, UIEventItem } from '@/types';
import { CameraAnnotations } from '../CameraAnnotations';
import {
  CameraSignalsProvider,
  cameraSignals,
  liveIncidentBoxes,
  useCameraSignals,
} from '../live/CameraSignals';
import { fetchEventDetail } from '@/lib/events-client';
vi.mock('@/lib/events-client', () => ({ fetchEventDetail: vi.fn() }));

function incident(id: string, eventType: UIEventItem['eventType'], now: number): UIEventItem {
  return {
    id,
    eventType,
    camera: { id: 'cam', name: 'Bếp' },
    detectedAt: new Date(now).toISOString(),
    priority: 'P0',
    status: 'NOTIFIED',
    isFalseAlarm: false,
    cameraCode: 'CAM 1',
    aiTag: '',
    relativeTimeText: '',
  };
}
const person = {
  id: 'person',
  x: 0.1,
  y: 0.2,
  width: 0.3,
  height: 0.4,
  confidence: 0.92,
  label: 'person',
};

it.each([
  ['PDA-BOX-009', 30_000, 1_000, true],
  ['PDA-BOX-009-02', -30_000, 1_000, true],
  ['PDA-BOX-009-03', 30_000, 12_000, false],
])(
  '%s uses the camera clock to decide whether to fetch incident details',
  async (_id, offset, age, visible) => {
    vi.useFakeTimers();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const serverNow = Date.parse('2026-01-01T00:00:00.000Z');
    vi.setSystemTime(serverNow + offset);
    const event = incident('clock-fixture', 'FIRE_SMOKE_DETECTED', serverNow - age);
    const load = vi.mocked(fetchEventDetail);
    load.mockReset().mockResolvedValue({ ...event, aiResults: [] } as unknown as EventDetail);
    const host = document.createElement('div');
    const root = createRoot(host);
    function Signals() {
      const { alerts } = useCameraSignals('cam', offset);
      return <output>{alerts.map(({ id }) => id).join(',')}</output>;
    }
    try {
      await act(async () => {
        root.render(
          <CameraSignalsProvider events={[event]}>
            <Signals />
          </CameraSignalsProvider>,
        );
      });
      expect(host.textContent).toBe(visible ? event.id : '');
      if (visible) expect(load).toHaveBeenCalledWith(event.id);
      else expect(load).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      load.mockReset();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  },
);

it('retries a failed detail request and cancels retries after its alert closes', async () => {
  vi.useFakeTimers();
  const now = Date.now();
  const event = incident('retry-fire', 'FIRE_SMOKE_DETECTED', now);
  const detail = {
    ...event,
    aiResults: [
      {
        module: 'M3_FIRE',
        label: event.eventType,
        status: 'SUCCESS',
        confidence: 0.9,
        metadata: { confirmedAt: event.detectedAt },
        boundingBox: { x: 0.1, y: 0.1, width: 0.3, height: 0.3 },
      },
    ],
  } as unknown as EventDetail;
  const load = vi.mocked(fetchEventDetail);
  load.mockReset();
  load.mockRejectedValueOnce(new Error('Temporarily unavailable')).mockResolvedValueOnce(detail);
  load.mockRejectedValue(new Error('Still unavailable'));
  const host = document.createElement('div');
  const root = createRoot(host);
  const render = (events: UIEventItem[]) =>
    act(async () =>
      root.render(
        <CameraSignalsProvider events={events}>
          <CameraAnnotations cameraId="cam" people={[]} height={562.5} />
        </CameraSignalsProvider>,
      ),
    );
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  try {
    await render([event]);
    expect(host.querySelector('[data-signal=fire]')).not.toBeNull();
    expect(host.querySelector('svg > g')).toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(2999));
    expect(load).toHaveBeenCalledOnce();
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(load).toHaveBeenLastCalledWith(event.id);
    expect(host.querySelector('svg > g')).not.toBeNull();
    const other = incident('retry-fall', 'FALL_DETECTED', now);
    await render([other]);
    expect(load).toHaveBeenCalledTimes(3);
    await render([{ ...other, status: 'CLOSED' }]);
    await act(async () => vi.advanceTimersByTimeAsync(3500));
    expect(load).toHaveBeenCalledTimes(3);
    expect(host.querySelector('[data-signal]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    load.mockReset();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it('shows recent unknown-person alerts with the stranger label', () => {
  const now = Date.now();
  const event = incident('stranger', 'UNKNOWN_PERSON', now);
  expect(
    cameraSignals([event, { ...event, id: 'invalid', detectedAt: 'invalid' }], 'cam', now),
  ).toEqual([{ id: 'stranger', kind: 'stranger', title: 'Người lạ' }]);
});
it('renders real fire/fall alerts and confirmed geometry in the common camera layer, never on another camera', async () => {
  vi.useFakeTimers();
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
    value: true,
    configurable: true,
  });
  const now = Date.now(),
    fire = incident('fire', 'FIRE_SMOKE_DETECTED', now),
    fall = incident('fall', 'FALL_DETECTED', now);
  const detail = (event: UIEventItem): EventDetail =>
    ({
      ...event,
      aiResults: [
        {
          module: event.id === 'fire' ? 'M3_FIRE' : 'M2A_FALL',
          label: event.eventType,
          status: 'SUCCESS',
          metadata: { confirmedAt: new Date(now).toISOString() },
          confidence: 0.98,
          boundingBox: { x: 0.1, y: 0.1, width: 0.4, height: 0.4 },
        },
      ],
    }) as unknown as EventDetail;
  vi.mocked(fetchEventDetail).mockImplementation(async (id) => detail(id === 'fire' ? fire : fall));
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        <CameraSignalsProvider events={[fire, fall]}>
          <section id="matching">
            <CameraAnnotations cameraId="cam" people={[person]} height={562.5} />
          </section>
          <section id="other">
            <CameraAnnotations cameraId="other" people={[]} height={562.5} />
          </section>
        </CameraSignalsProvider>,
      ),
    );
    expect(host.querySelector('#matching')?.textContent).toContain('person 92%');
    expect(host.querySelector('#matching [data-signal="fire"]')?.textContent).toContain(
      'Phát hiện lửa',
    );
    expect(host.querySelector('#matching [data-signal="fall"]')?.textContent).toContain('té ngã');
    expect(host.querySelectorAll('#matching svg > g')).toHaveLength(3);
    expect(host.querySelectorAll('#other [data-signal]')).toHaveLength(0);
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(host.querySelectorAll('#matching svg > g')).toHaveLength(3);
    await act(async () => vi.advanceTimersByTimeAsync(4500));
    expect(host.querySelectorAll('#matching svg > g')).toHaveLength(1); // no stale incident position
    expect(host.querySelector('#matching [data-signal="fire"]')).not.toBeNull();
    await act(async () =>
      root.render(
        <CameraSignalsProvider
          events={[
            { ...fire, status: 'RESOLVED' },
            { ...fall, isFalseAlarm: true },
          ]}
        >
          <CameraAnnotations cameraId="cam" people={[]} height={562.5} />
        </CameraSignalsProvider>,
      ),
    );
    expect(host.querySelector('[data-signal]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.useRealTimers();
  }
});
it('does not infer fire/fall boxes from a person result, unsuccessful AI or stale geometry', () => {
  const now = Date.now(),
    event = incident('x', 'FALL_DETECTED', now);
  const result = {
    module: 'M1_FACE',
    label: 'PERSON_DETECTED',
    status: 'SUCCESS',
    confidence: 0.9,
    boundingBox: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
    metadata: { confirmedAt: new Date(now).toISOString() },
  };
  expect(
    liveIncidentBoxes({ ...event, aiResults: [result] } as unknown as EventDetail, now),
  ).toEqual([]);
  expect(
    cameraSignals(
      [{ ...event, camera: { id: 'other', name: 'Other' } }] as UIEventItem[],
      'cam',
      now,
    ),
  ).toEqual([]);
});

it('never promotes old pending P0/P1 incidents into current fire or fall detections', () => {
  const now = Date.now();
  expect(
    cameraSignals(
      [
        incident('old-fire', 'FIRE_SMOKE_DETECTED', now - 86400000),
        incident('old-fall', 'FALL_DETECTED', now - 86400000),
      ],
      'cam',
      now,
    ),
  ).toEqual([]);
});

it('shows a recent fire alert while detail is pending, without inventing an incident box', async () => {
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
    value: true,
    configurable: true,
  });
  const event = incident('no-box', 'FIRE_SMOKE_DETECTED', Date.now());
  vi.mocked(fetchEventDetail).mockImplementation(() => new Promise(() => {}));
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        <CameraSignalsProvider events={[event]}>
          <CameraAnnotations cameraId="cam" people={[person]} height={562.5} />
        </CameraSignalsProvider>,
      ),
    );
    expect(host.querySelector('[data-signal="fire"]')).not.toBeNull();
    expect(host.querySelector('[data-signal="person"]')).not.toBeNull();
    expect(host.querySelectorAll('svg > g')).toHaveLength(1);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it.each([-5000, 5000])('accepts a recent detection with a %i ms viewer clock offset', (offset) => {
  const now = Date.now();
  const event = incident('clock-skew', 'FIRE_SMOKE_DETECTED', now);
  const detail = {
    ...event,
    aiResults: [
      {
        module: 'M3_FIRE',
        label: 'FIRE_SMOKE_DETECTED',
        status: 'SUCCESS',
        confidence: 0.92,
        boundingBox: { x: 0.1, y: 0.2, width: 0.3, height: 0.4 },
        metadata: { confirmedAt: new Date(now).toISOString() },
      },
    ],
  } as unknown as EventDetail;
  expect(cameraSignals([event], 'cam', now + offset)).toHaveLength(1);
  expect(liveIncidentBoxes(detail, now + offset)).toHaveLength(1);
});

it.each([0, 5000, -20_000, 20_000])(
  'shows confirmed geometry after a two-second delay with a %i ms client offset',
  async (offset) => {
    vi.useFakeTimers();
    const now = Date.now() - offset;
    const fire = incident('fast-fire', 'FIRE_SMOKE_DETECTED', now);
    const other = {
      ...incident('slow-fall', 'FALL_DETECTED', now),
      camera: { id: 'other', name: 'Cổng' },
    };
    const detail = {
      ...fire,
      aiResults: [
        {
          module: 'M3_FIRE',
          label: fire.eventType,
          status: 'SUCCESS',
          confidence: 0.9,
          metadata: { confirmedAt: new Date(now).toISOString() },
          boundingBox: { x: 0.1, y: 0.1, width: 0.3, height: 0.3 },
        },
      ],
    } as unknown as EventDetail;
    vi.mocked(fetchEventDetail).mockImplementation(
      (id) =>
        new Promise((resolve) => {
          if (id === fire.id) setTimeout(() => resolve(detail), 2000);
        }),
    );
    const host = document.createElement('div');
    const root = createRoot(host);
    const cameraClock = { clockOffsetMs: offset };
    try {
      await act(async () =>
        root.render(
          <CameraSignalsProvider events={[fire, other]}>
            <CameraAnnotations cameraId="cam" people={[]} height={562.5} {...cameraClock} />
          </CameraSignalsProvider>,
        ),
      );
      expect(host.querySelector('[data-signal="fire"]')).not.toBeNull();
      expect(host.querySelector('svg > g')).toBeNull();
      await act(async () => vi.advanceTimersByTimeAsync(2000));
      expect(host.querySelector('svg > g')).not.toBeNull();
    } finally {
      await act(async () => root.unmount());
      vi.useRealTimers();
    }
  },
);
