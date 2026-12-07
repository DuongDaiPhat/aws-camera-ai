'use client';

import { useEffect, useRef, useState } from 'react';
import type { CameraDebugStream } from '@/lib/cameras-client';
import type { CameraSourceType } from '@/types';
import type { DetectedPerson } from '../debug/PersonBoxLayer';
import type { DetectionFrame } from './detection-timeline';
import { LivePersonTracker } from './live-person-tracker';

const LIVE_BOX_FIT = { width: 1, height: 1 } as const;
const STREAM_REWIND_THRESHOLD_MS = 2000;

interface StreamClock {
  frameTime: number;
  receivedAt: number;
  pipelineAgeMs: number;
  epoch: number;
}

function sliceFromLastRewind(frames: DetectionFrame[]): DetectionFrame[] {
  for (let i = frames.length - 1; i > 0; i -= 1) {
    if (frames[i].frameTime < frames[i - 1].frameTime - STREAM_REWIND_THRESHOLD_MS) {
      return frames.slice(i);
    }
  }
  return frames;
}

function computePipelineAgeMs(serverTime: unknown, frameTime: number): number {
  const rawAge = typeof serverTime === 'number' ? serverTime - frameTime : 0;
  return Math.max(0, Math.min(350, rawAge));
}

function detectionsMatch(previous: DetectedPerson[], next: DetectedPerson[]): boolean {
  if (previous.length !== next.length) return false;
  return previous.every((item, i) => {
    const candidate = next[i];
    return (
      item.id === candidate.id &&
      item.x === candidate.x &&
      item.y === candidate.y &&
      item.width === candidate.width &&
      item.height === candidate.height &&
      item.confidence === candidate.confidence &&
      item.label === candidate.label
    );
  });
}

function syncStreamFrames(
  tracker: LivePersonTracker,
  rawFrames: DetectionFrame[],
  serverTime: unknown,
  currentClock: StreamClock | null,
  receivedAt: number,
): StreamClock | null {
  const framesToProcess = sliceFromLastRewind(rawFrames);
  const latestFrame =
    framesToProcess.length > 0 ? framesToProcess[framesToProcess.length - 1] : null;
  if (!latestFrame) return currentClock;

  const isRewind =
    framesToProcess !== rawFrames ||
    (currentClock !== null &&
      latestFrame.frameTime < currentClock.frameTime - STREAM_REWIND_THRESHOLD_MS);

  if (isRewind) {
    tracker.clear();
  }

  // Keep the tracker and render loop across HTTP responses. A duplicate poll
  // must not reset boxes, filtering history, or their expiry timestamps.
  tracker.update(framesToProcess, receivedAt);

  if (!currentClock || latestFrame.frameTime > currentClock.frameTime || isRewind) {
    return {
      frameTime: latestFrame.frameTime,
      receivedAt,
      pipelineAgeMs: computePipelineAgeMs(serverTime, latestFrame.frameTime),
      epoch: (currentClock?.epoch ?? 0) + (isRewind ? 1 : 0),
    };
  }

  return currentClock;
}

export function personBoxFitForSource(_sourceType: CameraSourceType | undefined): {
  width: number;
  height: number;
} {
  return LIVE_BOX_FIT;
}

export function useLivePersonDetections(
  data: CameraDebugStream | null,
  cameraId: string,
  enabled: boolean,
  sourceType: CameraSourceType | undefined,
): DetectedPerson[] {
  const [people, setPeople] = useState<{ cameraId: string; detections: DetectedPerson[] }>({
    cameraId,
    detections: [],
  });
  const [tracker] = useState(() => new LivePersonTracker());
  const clockRef = useRef<StreamClock | null>(null);

  useEffect(() => {
    tracker.clear();
    clockRef.current = null;
    setPeople({ cameraId, detections: [] });
    if (!enabled) return;
    const boxFit = personBoxFitForSource(sourceType);
    let animation: number;
    let lastTime = -Infinity;
    let lastEpoch = 0;
    const draw = () => {
      const clock = clockRef.current;
      if (clock) {
        const renderNow = performance.now();
        const streamNow = clock.frameTime + renderNow - clock.receivedAt;
        if (clock.epoch !== lastEpoch) {
          lastEpoch = clock.epoch;
          lastTime = streamNow;
        } else {
          lastTime = Math.max(lastTime, streamNow);
        }
        const detections = tracker.get(lastTime, boxFit, clock.pipelineAgeMs, renderNow);
        setPeople((previous) =>
          previous.cameraId === cameraId && detectionsMatch(previous.detections, detections)
            ? previous
            : { cameraId, detections },
        );
      }
      animation = requestAnimationFrame(draw);
    };
    animation = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(animation);
  }, [cameraId, enabled, sourceType, tracker]);

  useEffect(() => {
    if (!enabled || data?.cameraId !== cameraId || !data.detectionFrames) return;
    clockRef.current = syncStreamFrames(
      tracker,
      data.detectionFrames,
      data.serverTime,
      clockRef.current,
      performance.now(),
    );
  }, [data, cameraId, enabled, tracker]);
  return enabled && people.cameraId === cameraId && data?.cameraId === cameraId
    ? people.detections
    : [];
}
