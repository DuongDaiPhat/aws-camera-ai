// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { PlaybackCamera, RecordingDay } from '@/types';
import { ArchiveTimeline } from './ArchiveTimeline';
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });
it('previews a dragged time but commits only once on release, with keyboard alternatives', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const camera: PlaybackCamera = {
    id: 'cam',
    name: 'Bếp',
    timeZone: 'UTC',
    isEnabled: true,
    recordingEnabled: true,
    retentionDays: 30,
  };
  const day: RecordingDay = {
    cameraId: 'cam',
    date: '1970-01-01',
    timeZone: 'UTC',
    dayStartAt: new Date(0).toISOString(),
    dayEndAt: new Date(100000).toISOString(),
    recordingEnabled: true,
    retentionDays: 30,
    isFutureDate: false,
    segments: [],
  };
  const seek = vi.fn();
  try {
    await act(async () =>
      root.render(
        <ArchiveTimeline
          cameras={[camera]}
          days={{ cam: day }}
          activeId="cam"
          bounds={{ start: 0, end: 100000 }}
          range={{ start: 0, end: 100000 }}
          cursor={10000}
          timeZone="UTC"
          onRange={vi.fn()}
          onSeek={seek}
        />,
      ),
    );
    const track = host.querySelector<HTMLDivElement>('[role="slider"]')!;
    track.setPointerCapture = vi.fn();
    track.releasePointerCapture = vi.fn();
    vi.spyOn(track, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      right: 200,
      bottom: 40,
      width: 200,
      height: 40,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    const pointer = async (type: string, x: number) =>
      act(async () => {
        const event = new Event(type, { bubbles: true });
        Object.assign(event, { clientX: x, button: 0, pointerId: 1 });
        track.dispatchEvent(event);
      });
    await pointer('pointerdown', 50);
    await pointer('pointermove', 150);
    expect(seek).not.toHaveBeenCalled();
    await pointer('pointerup', 150);
    expect(seek).toHaveBeenCalledTimes(1);
    expect(seek).toHaveBeenLastCalledWith(75000, 'cam');
    await act(async () =>
      track.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })),
    );
    expect(seek).toHaveBeenLastCalledWith(20000, 'cam');

    await act(async () => {
      track.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowLeft', shiftKey: true, bubbles: true }),
      );
      track.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', shiftKey: true, bubbles: true }),
      );
      track.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
      track.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    });
    expect(seek).toHaveBeenCalledWith(0, 'cam');
    expect(seek).toHaveBeenCalledWith(99999, 'cam');

    // Non-left pointer button ignored; pointercancel clears dragging
    const callsBeforeRightClick = seek.mock.calls.length;
    await act(async () => {
      const rightDown = new Event('pointerdown', { bubbles: true });
      Object.assign(rightDown, { clientX: 50, button: 2, pointerId: 1 });
      track.dispatchEvent(rightDown);
    });
    expect(seek.mock.calls.length).toBe(callsBeforeRightClick);

    await pointer('pointerdown', 60);
    await act(async () => {
      track.dispatchEvent(new Event('pointercancel', { bubbles: true }));
    });
    expect(seek.mock.calls.length).toBe(callsBeforeRightClick);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it('renders coverage bars, zoomed 24:00 boundary, and invokes zoom and pan buttons', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const onRange = vi.fn();
  const camera: PlaybackCamera = {
    id: 'cam',
    name: 'Phòng ngủ',
    timeZone: 'UTC',
    isEnabled: true,
    recordingEnabled: true,
    retentionDays: 30,
  };
  const day: RecordingDay = {
    cameraId: 'cam',
    date: '1970-01-01',
    timeZone: 'UTC',
    dayStartAt: new Date(0).toISOString(),
    dayEndAt: new Date(86400000).toISOString(),
    recordingEnabled: true,
    retentionDays: 30,
    isFutureDate: false,
    segments: [
      {
        id: 's1',
        startAt: new Date(3600000).toISOString(),
        endAt: new Date(7200000).toISOString(),
        durationSeconds: 3600,
        hasMotion: false,
      },
    ],
  };

  try {
    // Full day shows 24:00 at rightmost ruler tick; clicking 1 giờ triggers onRange
    await act(async () =>
      root.render(
        <ArchiveTimeline
          cameras={[camera]}
          days={{}}
          activeId="cam"
          bounds={{ start: 0, end: 86400000 }}
          range={{ start: 0, end: 86400000 }}
          cursor={null}
          timeZone="UTC"
          onRange={onRange}
          onSeek={vi.fn()}
        />,
      ),
    );
    expect(host.textContent).toContain('24:00');
    expect(host.textContent).toContain('Đang tải…');

    // Render zoomed mid-day range with coverage bar so prev/next range buttons are enabled
    await act(async () =>
      root.render(
        <ArchiveTimeline
          cameras={[camera]}
          days={{ cam: day }}
          activeId="cam"
          bounds={{ start: 0, end: 86400000 }}
          range={{ start: 3000000, end: 10200000 }}
          cursor={5000000}
          timeZone="UTC"
          onRange={onRange}
          onSeek={vi.fn()}
        />,
      ),
    );

    const prevRange = host.querySelector(
      '[aria-label="Khoảng thời gian trước"]',
    ) as HTMLButtonElement;
    const nextRange = host.querySelector(
      '[aria-label="Khoảng thời gian sau"]',
    ) as HTMLButtonElement;
    const hourBtn = Array.from(host.querySelectorAll('button')).find(
      (b) => b.textContent === '1 giờ',
    );
    await act(async () => {
      hourBtn?.click();
      prevRange.click();
      nextRange.click();
    });
    expect(onRange).toHaveBeenCalledTimes(3);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
