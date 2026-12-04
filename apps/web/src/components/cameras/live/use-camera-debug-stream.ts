'use client';

import { useEffect, useState } from 'react';
import { fetchCameraDebugStream, type CameraDebugStream } from '@/lib/cameras-client';
import { ApiError } from '@/lib/api-client';
import { stopCameraReaders } from './camera-reader';

export const DEBUG_STREAM_POLL_MS = 125;
export const COMPACT_STREAM_POLL_MS = 5000;
const ERROR_RETRY_MS = 2000;
// The backend only reuses tokens with at least 30 seconds of validity remaining.
const READ_URL_TTL_MS = 28_000;
interface Snapshot {
  data: CameraDebugStream | null;
  error: boolean;
  clockOffsetMs?: number;
}
type Listener = (snapshot: Snapshot) => void;
interface Subscription {
  snapshot: Snapshot;
  listeners: Map<Listener, number>;
  timer?: ReturnType<typeof setTimeout>;
  stopped: boolean;
  controller: AbortController;
}
const subscriptions = new Map<string, Subscription>();
const readUrls = new Map<string, { url: string; expiresAt: number }>();
const EMPTY: Snapshot = { data: null, error: false };

function cachedRead(cameraId: string): Snapshot {
  const now = Date.now();
  for (const [id, entry] of readUrls) {
    if (entry.expiresAt <= now) readUrls.delete(id);
  }
  const cached = readUrls.get(cameraId);
  return cached
    ? { data: { cameraId, streamUrl: cached.url, detections: [], activeZones: [] }, error: false }
    : EMPTY;
}

export function forgetCameraRead(cameraId: string) {
  readUrls.delete(cameraId);
  stopCameraReaders(cameraId);
}

function stopSubscription(entry: Subscription) {
  entry.stopped = true;
  entry.controller.abort();
  clearTimeout(entry.timer);
}

export function clearCameraDebugStreams() {
  readUrls.clear();
  for (const entry of subscriptions.values()) stopSubscription(entry);
  subscriptions.clear();
}

/** A dashboard tile and its area card share one ordered polling loop. */
export function subscribeCameraDebug(
  cameraId: string,
  listener: Listener,
  interval = DEBUG_STREAM_POLL_MS,
): () => void {
  let entry = subscriptions.get(cameraId);
  if (!entry) {
    entry = {
      snapshot: cachedRead(cameraId),
      listeners: new Map(),
      stopped: false,
      controller: new AbortController(),
    };
    subscriptions.set(cameraId, entry);
  }
  const current = entry;
  const previousInterval = Math.min(...current.listeners.values());
  current.listeners.set(listener, interval);
  listener(current.snapshot);
  async function poll(): Promise<void> {
    current.timer = undefined;
    const startedAt = Date.now();
    try {
      const data = await fetchCameraDebugStream(cameraId, current.controller.signal);
      if (current.stopped) return;
      // A late response for another camera must never paint this viewport.
      if (data.cameraId && data.cameraId !== cameraId) throw new Error('Camera response mismatch');
      if (data.streamUrl) {
        readUrls.set(cameraId, { url: data.streamUrl, expiresAt: Date.now() + READ_URL_TTL_MS });
      } else forgetCameraRead(cameraId);
      const clockOffsetMs =
        typeof data.serverTime === 'number' && Number.isFinite(data.serverTime)
          ? (startedAt + Date.now()) / 2 - data.serverTime
          : undefined;
      current.snapshot = { data, error: false, clockOffsetMs };
    } catch (error) {
      if (current.stopped) return;
      // Keep an established player on transient API failures. The tracker expires old boxes.
      const denied = error instanceof ApiError && (error.status === 401 || error.status === 403);
      if (denied) forgetCameraRead(cameraId);
      current.snapshot = denied
        ? { data: null, error: true }
        : { ...current.snapshot, error: true };
    }
    for (const notify of current.listeners.keys()) notify(current.snapshot);
    if (!current.stopped) {
      current.timer = setTimeout(
        () => void poll(),
        current.snapshot.error ? ERROR_RETRY_MS : Math.min(...current.listeners.values()),
      );
    }
  }
  if (current.listeners.size === 1) void poll();
  else if (interval < previousInterval && current.timer !== undefined && !current.snapshot.error) {
    clearTimeout(current.timer);
    void poll();
  }
  return () => {
    current.listeners.delete(listener);
    if (current.listeners.size) return;
    stopSubscription(current);
    if (subscriptions.get(cameraId) === current) subscriptions.delete(cameraId);
  };
}

export function useCameraDebugStream(
  cameraId: string,
  enabled: boolean,
  retain = false,
  interval = DEBUG_STREAM_POLL_MS,
): Snapshot {
  const [state, setState] = useState<{ id: string; snapshot: Snapshot }>({
    id: '',
    snapshot: EMPTY,
  });
  useEffect(() => {
    if (!enabled) return;
    return subscribeCameraDebug(
      cameraId,
      (snapshot) => {
        if (snapshot !== EMPTY) setState({ id: cameraId, snapshot });
      },
      interval,
    );
  }, [cameraId, enabled, interval]);
  useEffect(() => {
    if (!enabled && !retain) setState({ id: '', snapshot: EMPTY });
  }, [enabled, retain]);
  return (enabled || retain) && state.id === cameraId ? state.snapshot : EMPTY;
}
