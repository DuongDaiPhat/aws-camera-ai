'use client';
import { useEffect, useRef, useState } from 'react';
import { getRecordingDay } from '@/lib/playback-client';
import type { RecordingDay } from '@/types';

const ARCHIVE_REFRESH_MS = 10_000;
const RECORDING_DAY_TTL_MS = 15_000;
const MAX_CACHED_DAYS = 16;
const MAX_PARALLEL = 2;

interface CachedRecordingDay {
  day: RecordingDay;
  expiresAt: number;
}

const recordingDaysCache = new Map<string, CachedRecordingDay>();

function dayCacheKey(date: string, cameraId: string): string {
  return `${date}:${cameraId}`;
}

function getWarmDay(date: string, cameraId: string, now: number): RecordingDay | undefined {
  const key = dayCacheKey(date, cameraId);
  const entry = recordingDaysCache.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= now) {
    recordingDaysCache.delete(key);
    return undefined;
  }
  return entry.day;
}

function storeWarmDay(date: string, cameraId: string, day: RecordingDay): void {
  const key = dayCacheKey(date, cameraId);
  if (recordingDaysCache.has(key)) recordingDaysCache.delete(key);
  recordingDaysCache.set(key, { day, expiresAt: Date.now() + RECORDING_DAY_TTL_MS });
  while (recordingDaysCache.size > MAX_CACHED_DAYS) {
    const oldestKey = recordingDaysCache.keys().next().value;
    if (!oldestKey) break;
    recordingDaysCache.delete(oldestKey);
  }
}

function readWarmDays(cameraIds: string[], date: string): Record<string, RecordingDay> {
  const now = Date.now();
  const warm: Record<string, RecordingDay> = {};
  for (const id of cameraIds) {
    const cached = getWarmDay(date, id, now);
    if (cached) warm[id] = cached;
  }
  return warm;
}

export function clearRecordingDaysCache(): void {
  recordingDaysCache.clear();
}

export function useRecordingDays(cameraIds: string[], date: string, active = true) {
  const key = cameraIds.join('|');
  const [days, setDays] = useState<Record<string, RecordingDay>>(() =>
    readWarmDays(cameraIds, date),
  );
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [isRefreshing, setRefreshing] = useState(false);
  const reload = useRef<() => Promise<boolean>>(async () => false);

  useEffect(() => {
    const ids = key.split('|').filter(Boolean);
    const warm = readWarmDays(ids, date);
    if (Object.keys(warm).length > 0) {
      setDays((old) => ({ ...old, ...warm }));
    }

    if (!active) {
      reload.current = async () => false;
      setRefreshing(false);
      return;
    }

    const controller = new AbortController();
    let inFlight: Promise<boolean> | null = null;

    const load = (force = false): Promise<boolean> => {
      if (inFlight) return inFlight;
      const now = Date.now();
      const targetIds = force ? ids : ids.filter((id) => !getWarmDay(date, id, now));
      if (targetIds.length === 0) return Promise.resolve(true);

      setRefreshing(true);
      let index = 0;
      let success = true;
      const worker = async () => {
        while (index < targetIds.length && !controller.signal.aborted) {
          const id = targetIds[index++];
          try {
            const day = await getRecordingDay(id, date, controller.signal);
            if (!controller.signal.aborted) {
              storeWarmDay(date, id, day);
              setDays((old) => ({ ...old, [id]: day }));
              setErrors((old) => ({ ...old, [date + ':' + id]: '' }));
            }
          } catch (error: unknown) {
            success = false;
            if (!controller.signal.aborted) {
              setErrors((old) => ({
                ...old,
                [date + ':' + id]:
                  error instanceof Error ? error.message : 'Không tải được bản ghi.',
              }));
            }
          }
        }
      };

      inFlight = Promise.all(
        Array.from({ length: Math.min(targetIds.length, MAX_PARALLEL) }, worker),
      )
        .then(() => success && !controller.signal.aborted)
        .finally(() => {
          inFlight = null;
          if (!controller.signal.aborted) setRefreshing(false);
        });
      return inFlight;
    };

    reload.current = () => load(true);
    void load(false);
    const timer = setInterval(() => {
      if (!document.hidden) void load(true);
    }, ARCHIVE_REFRESH_MS);

    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [key, date, active]);

  return {
    days: daysForDate(days, date),
    errors: Object.fromEntries(cameraIds.map((id) => [id, errors[date + ':' + id] ?? ''])),
    isRefreshing,
    retry: () => reload.current(),
  };
}

function daysForDate(days: Record<string, RecordingDay>, date: string) {
  return Object.fromEntries(Object.entries(days).filter(([, day]) => day.date === date));
}
