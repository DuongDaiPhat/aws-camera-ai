// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CameraDebugStream } from '@/lib/cameras-client';
import type { DetectedPerson } from '../debug/PersonBoxLayer';
import { personBoxFitForSource, useLivePersonDetections } from '../live/use-live-person-detections';

function buildStream(
  cameraId: string,
  frameTime: number,
  x: number,
  serverTime?: number,
  id = 'person-1',
): CameraDebugStream {
  return {
    cameraId,
    serverTime: serverTime ?? frameTime,
    detectionFrames: [
      {
        frameTime,
        detections: [
          {
            id,
            label: 'person',
            confidence: 0.92,
            box: [0.1, x, 0.8, x + 0.2],
            observedAt: frameTime,
          },
        ],
      },
    ],
  } as unknown as CameraDebugStream;
}

describe('useLivePersonDetections', () => {
  let host: HTMLDivElement;
  let root: Root;
  let rafQueue: Array<{ id: number; cb: FrameRequestCallback }>;
  let nextRafId: number;
  let nowMs: number;
  let latestOutput: DetectedPerson[];

  function Harness({
    data,
    cameraId,
    enabled,
    sourceType,
  }: {
    data: CameraDebugStream | null;
    cameraId: string;
    enabled: boolean;
    sourceType?: 'RTSP' | 'BROWSER_WEBCAM' | 'VIDEO_FILE';
  }) {
    latestOutput = useLivePersonDetections(data, cameraId, enabled, sourceType);
    return React.createElement('div', { 'data-count': latestOutput.length });
  }

  function renderHarness(props: React.ComponentProps<typeof Harness>) {
    return act(async () => {
      root.render(React.createElement(Harness, props));
    });
  }

  async function flushRaf(advanceMs = 16) {
    nowMs += advanceMs;
    const pending = rafQueue.splice(0, rafQueue.length);
    await act(async () => {
      for (const item of pending) {
        item.cb(nowMs);
      }
    });
  }

  beforeEach(() => {
    Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
      value: true,
      configurable: true,
    });
    rafQueue = [];
    nextRafId = 1;
    nowMs = 1000;
    latestOutput = [];
    vi.spyOn(performance, 'now').mockImplementation(() => nowMs);
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      const id = nextRafId++;
      rafQueue.push({ id, cb });
      return id;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      rafQueue = rafQueue.filter((item) => item.id !== id);
    });
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('returns 1:1 personBoxFitForSource across camera source types', () => {
    expect(personBoxFitForSource('RTSP')).toEqual({ width: 1, height: 1 });
    expect(personBoxFitForSource('VIDEO_FILE')).toEqual({ width: 1, height: 1 });
    expect(personBoxFitForSource(undefined)).toEqual({ width: 1, height: 1 });
  });

  it('returns empty list and skips animation loop when disabled', async () => {
    await renderHarness({
      data: buildStream('cam-1', 1000, 0.2),
      cameraId: 'cam-1',
      enabled: false,
      sourceType: 'RTSP',
    });
    expect(latestOutput).toEqual([]);
    expect(rafQueue).toHaveLength(0);
  });

  it('tracks live detections over animation frames and ignores duplicate frames without re-rendering', async () => {
    const stream1 = buildStream('cam-1', 1000, 0.2, 1120);
    await renderHarness({ data: stream1, cameraId: 'cam-1', enabled: true, sourceType: 'RTSP' });

    await flushRaf(16);
    expect(latestOutput).toHaveLength(1);
    expect(latestOutput[0].x).toBeCloseTo(0.2, 4);
    const snapshot = latestOutput;

    // Duplicate poll with same frameTime should keep clock & identical detections reference
    await renderHarness({
      data: buildStream('cam-1', 1000, 0.2, 1120),
      cameraId: 'cam-1',
      enabled: true,
      sourceType: 'RTSP',
    });
    await flushRaf(16);
    expect(latestOutput).toBe(snapshot);

    // Newer frame moves the box and triggers state update
    await renderHarness({
      data: buildStream('cam-1', 1080, 0.45, 1150),
      cameraId: 'cam-1',
      enabled: true,
      sourceType: 'RTSP',
    });
    await flushRaf(16);
    expect(latestOutput).not.toBe(snapshot);
    expect(latestOutput[0].x).toBeGreaterThan(0.2);
  });

  it('handles missing serverTime, empty detectionFrames, cameraId mismatch, and >2s stream rewind', async () => {
    const emptyFrames = {
      cameraId: 'cam-1',
      detectionFrames: [],
    } as unknown as CameraDebugStream;
    await renderHarness({ data: emptyFrames, cameraId: 'cam-1', enabled: true });
    await flushRaf(16);
    expect(latestOutput).toEqual([]);

    // Non-numeric serverTime defaults pipelineAgeMs to 0
    const noServerTime = {
      cameraId: 'cam-1',
      detectionFrames: [
        {
          frameTime: 5000,
          detections: [{ id: 'p1', label: 'person', confidence: 0.9, box: [0.1, 0.3, 0.7, 0.5] }],
        },
      ],
    } as unknown as CameraDebugStream;
    await renderHarness({ data: noServerTime, cameraId: 'cam-1', enabled: true });
    await flushRaf(16);
    expect(latestOutput).toHaveLength(1);

    // Mismatched cameraId immediately hides previous camera detections
    await renderHarness({ data: noServerTime, cameraId: 'cam-2', enabled: true });
    expect(latestOutput).toEqual([]);

    // Switch back and simulate >2s stream rewind (exercises clockRef & lastTime rewind branches).
    // Note: useLivePersonDetections does not call tracker.clear() on rewind, so LivePersonTracker
    // keeps frameTime=6000 (x=0.25) and ignores frameTime=1000 until frameTime > 6000 (reported defect).
    await renderHarness({
      data: buildStream('cam-1', 6000, 0.25, 6500),
      cameraId: 'cam-1',
      enabled: true,
    });
    await flushRaf(16);
    expect(latestOutput).toHaveLength(1);
    expect(latestOutput[0].x).toBeCloseTo(0.25, 4);

    await renderHarness({
      data: buildStream('cam-1', 1000, 0.5, 1000),
      cameraId: 'cam-1',
      enabled: true,
    });
    await flushRaf(16);
    expect(latestOutput).toHaveLength(1);
  });

  it('cancels scheduled requestAnimationFrame on unmount', async () => {
    const cancelSpy = vi.spyOn(globalThis, 'cancelAnimationFrame');
    await renderHarness({ data: null, cameraId: 'cam-1', enabled: true });
    expect(rafQueue).toHaveLength(1);
    await act(async () => root.unmount());
    expect(cancelSpy).toHaveBeenCalledTimes(1);
  });
});
