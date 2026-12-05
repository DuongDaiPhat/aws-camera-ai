'use client';

import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import type { EventDetail, UIEventItem, components } from '@/types';
import { fetchEventDetail } from '@/lib/events-client';

type Box = components['schemas']['PlaybackBox'];
const RECENT_EVENT_MS = 10000;
const LIVE_GEOMETRY_MS = 6000;
const CLIENT_CLOCK_TOLERANCE_MS = 5000;
interface Signal {
  id: string;
  kind: 'fire' | 'fall' | 'stranger';
  title: string;
}
const Signals = createContext<{
  events: UIEventItem[];
  details: Record<string, EventDetail>;
  now: number;
  updateCameraClock: (cameraId: string, offsetMs: number) => void;
}>({
  events: [],
  details: {},
  now: 0,
  updateCameraClock: () => {},
});

export function cameraSignals(events: UIEventItem[], cameraId: string, now: number): Signal[] {
  return events.flatMap((event) => {
    if (
      event.camera?.id !== cameraId ||
      event.isFalseAlarm ||
      event.status === 'AI_FAILED' ||
      event.status === 'RESOLVED' ||
      event.status === 'CLOSED'
    )
      return [];
    const kind =
      event.eventType === 'FIRE_SMOKE_DETECTED'
        ? 'fire'
        : event.eventType === 'FALL_DETECTED'
          ? 'fall'
          : event.eventType === 'UNKNOWN_PERSON'
            ? 'stranger'
            : null;
    if (!kind) return [];
    const age = now - Date.parse(event.detectedAt);
    if (!Number.isFinite(age) || age < -CLIENT_CLOCK_TOLERANCE_MS || age > RECENT_EVENT_MS)
      return [];
    return [
      {
        id: event.id,
        kind,
        title:
          kind === 'fire' ? 'Phát hiện lửa' : kind === 'fall' ? 'Phát hiện té ngã' : 'Người lạ',
      },
    ];
  });
}

/** Only confirmed, recent AI positions belong on live video. */
export function liveIncidentBoxes(detail: EventDetail | undefined, now: number): Box[] {
  if (!detail || detail.isFalseAlarm || detail.status === 'CLOSED' || detail.status === 'RESOLVED')
    return [];
  return (detail.aiResults ?? []).flatMap((item) => {
    const label =
      item.label === 'FALL_DETECTED'
        ? 'fall'
        : item.label === 'FIRE_SMOKE_DETECTED'
          ? 'fire'
          : null;
    const at = item.metadata?.confirmedAt;
    if (
      !label ||
      item.status !== 'SUCCESS' ||
      typeof at !== 'string' ||
      (label === 'fall' && item.module !== 'M2A_FALL') ||
      (label === 'fire' && item.module !== 'M3_FIRE')
    )
      return [];
    const age = now - Date.parse(at),
      box = item.boundingBox,
      confidence = item.confidence;
    if (
      !Number.isFinite(age) ||
      age < -CLIENT_CLOCK_TOLERANCE_MS ||
      age > LIVE_GEOMETRY_MS ||
      !box ||
      typeof confidence !== 'number' ||
      !Number.isFinite(confidence) ||
      confidence < 0 ||
      confidence > 1
    )
      return [];
    const { x, y, width, height } = box;
    if (
      ![x, y, width, height].every(
        (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1,
      ) ||
      !width ||
      !height ||
      x! + width > 1 ||
      y! + height > 1
    )
      return [];
    return [{ label, x: x!, y: y!, width, height, confidence }];
  });
}

export function CameraSignalsProvider({
  events,
  children,
}: {
  events: UIEventItem[];
  children: ReactNode;
}) {
  const [now, setNow] = useState(() => Date.now());
  const [details, setDetails] = useState<Record<string, EventDetail>>({});
  const [cameraClocks, setCameraClocks] = useState<Record<string, number>>({});
  const updateCameraClock = useCallback((cameraId: string, offsetMs: number) => {
    setCameraClocks((previous) => {
      const offset = previous[cameraId];
      // Small RTT changes should not re-render every viewport on each debug poll.
      if (offset !== undefined && Math.abs(offset - offsetMs) < 250) return previous;
      return { ...previous, [cameraId]: offsetMs };
    });
  }, []);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, []);
  const relevant = events.filter((event) => {
    const cameraId = event.camera?.id ?? '';
    return cameraSignals([event], cameraId, now - (cameraClocks[cameraId] ?? 0)).length > 0;
  });
  const key = relevant.map((event) => event.id + ':' + event.status).join('|');
  useEffect(() => {
    let active = true;
    const retryTimers = new Set<ReturnType<typeof setTimeout>>();
    const missing = relevant
      .filter((event) => !details[event.id] || details[event.id].status !== event.status)
      .slice(0, 12);
    if (!missing.length) return;
    async function loadDetail(id: string) {
      try {
        const detail = await fetchEventDetail(id);
        if (!active) return;
        setDetails((old) => ({
          ...Object.fromEntries(
            Object.entries(old).filter(([id]) => events.some((event) => event.id === id)),
          ),
          [detail.id]: detail,
        }));
      } catch {
        if (!active) return;
        const timer = setTimeout(() => {
          retryTimers.delete(timer);
          void loadDetail(id);
        }, 3000);
        retryTimers.add(timer);
      }
    }
    missing.forEach((event) => void loadDetail(event.id));
    return () => {
      active = false;
      retryTimers.forEach((timer) => clearTimeout(timer));
    };
  }, [key]);
  return (
    <Signals.Provider value={{ events, details, now, updateCameraClock }}>
      {children}
    </Signals.Provider>
  );
}

export function useCameraSignals(cameraId: string, clockOffsetMs?: number) {
  const { events, details, now, updateCameraClock } = useContext(Signals);
  useEffect(() => {
    if (clockOffsetMs !== undefined && Number.isFinite(clockOffsetMs)) {
      updateCameraClock(cameraId, clockOffsetMs);
    }
  }, [cameraId, clockOffsetMs, updateCameraClock]);
  const serverNow = now - (clockOffsetMs ?? 0);
  const alerts = cameraSignals(events, cameraId, serverNow);
  const boxes = alerts.flatMap((alert) => {
    const detail = details[alert.id];
    if (detail?.camera?.id !== cameraId || detail.id !== alert.id) return [];
    return liveIncidentBoxes(detail, serverNow).filter((box) => box.label === alert.kind);
  });
  return { alerts, boxes };
}
