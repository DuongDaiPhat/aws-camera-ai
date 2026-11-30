'use client';

import { useEffect, useRef, useState } from 'react';
import type { CameraDebugStream } from '@/lib/cameras-client';
import type { CameraSourceType } from '@/types';
import type { DetectedPerson } from '../debug/PersonBoxLayer';
import { LivePersonTracker } from './live-person-tracker';

const LIVE_BOX_FIT = { width: 1, height: 1 } as const;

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
  const clockRef = useRef<{ frameTime: number; receivedAt: number; pipelineAgeMs: number } | null>(
    null,
  );

  useEffect(() => {
    tracker.clear();
    clockRef.current = null;
    setPeople({ cameraId, detections: [] });
    if (!enabled) return;
    const boxFit = personBoxFitForSource(sourceType);
    let animation: number;
    let lastTime = -Infinity;
    const draw = () => {
      const clock = clockRef.current;
      if (clock) {
        const renderNow = performance.now();
        const streamNow = clock.frameTime + renderNow - clock.receivedAt;
        if (streamNow < lastTime - 2000) {
          lastTime = streamNow;
        } else {
          lastTime = Math.max(lastTime, streamNow);
        }
        const detections = tracker.get(lastTime, boxFit, clock.pipelineAgeMs, renderNow);

        setPeople((previous) => {
          const unchanged =
            previous.cameraId === cameraId &&
            previous.detections.length === detections.length &&
            previous.detections.every((item, i) => {
              const next = detections[i];
              return (
                item.id === next.id &&
                item.x === next.x &&
                item.y === next.y &&
                item.width === next.width &&
                item.height === next.height &&
                item.confidence === next.confidence &&
                item.label === next.label
              );
            });
          return unchanged ? previous : { cameraId, detections };
        });
      }
      animation = requestAnimationFrame(draw);
    };
    animation = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(animation);
  }, [cameraId, enabled, sourceType, tracker]);

  useEffect(() => {
    if (!enabled || data?.cameraId !== cameraId || !data.detectionFrames) return;

    const receivedAt = performance.now();
    // Keep the tracker and render loop across HTTP responses. A duplicate poll
    // must not reset boxes, filtering history, or their expiry timestamps.
    tracker.update(data.detectionFrames, receivedAt);

    const latestFrame =
      data.detectionFrames.length > 0
        ? data.detectionFrames[data.detectionFrames.length - 1]
        : null;

    if (latestFrame) {
      if (
        !clockRef.current ||
        latestFrame.frameTime > clockRef.current.frameTime ||
        latestFrame.frameTime < clockRef.current.frameTime - 2000
      ) {
        const rawAge =
          typeof data.serverTime === 'number' ? data.serverTime - latestFrame.frameTime : 0;
        const pipelineAgeMs = Math.max(0, Math.min(350, rawAge));
        clockRef.current = {
          frameTime: latestFrame.frameTime,
          receivedAt,
          pipelineAgeMs,
        };
      }
    }
  }, [data, cameraId, enabled, tracker]);
  return enabled && people.cameraId === cameraId && data?.cameraId === cameraId
    ? people.detections
    : [];
}
