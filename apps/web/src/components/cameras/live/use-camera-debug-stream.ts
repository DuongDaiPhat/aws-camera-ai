'use client';

import { useEffect, useState } from 'react';
import {
  fetchCameraDebugStream,
  subscribeCameraDebugStream,
  type CameraDebugStream,
} from '@/lib/cameras-client';
import { ApiError, getAccessToken } from '@/lib/api-client';
import { stopCameraReaders } from './camera-reader';

export const DEBUG_STREAM_POLL_MS = 125;
export const COMPACT_STREAM_POLL_MS = 5000;
export const SSE_RECOVERY_COOLDOWN_MS = 30_000;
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
  sseRetryTimer?: ReturnType<typeof setTimeout>;
  stopSse?: () => void;
  sseIntervalMs?: number;
  sseDisabled: boolean;
  authDenied: boolean;
  inFlight: boolean;
  stopped: boolean;
  controller: AbortController;
  cleanupVisibility?: () => void;
  syncTransport: (previousInterval?: number, addedInterval?: number) => void;
}
const subscriptions = new Map<string, Subscription>();
const readUrls = new Map<string, { url: string; expiresAt: number }>();
const EMPTY: Snapshot = { data: null, error: false };

function isDocumentHidden(): boolean {
  return typeof document !== 'undefined' && document.hidden;
}

function canUseDebugSse(): boolean {
  if (typeof window === 'undefined' || typeof window.EventSource !== 'function') return false;
  try {
    return (
      typeof getAccessToken === 'function' &&
      Boolean(getAccessToken()) &&
      typeof subscribeCameraDebugStream === 'function'
    );
  } catch {
    return false;
  }
}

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

function closeSse(entry: Subscription) {
  entry.stopSse?.();
  entry.stopSse = undefined;
  entry.sseIntervalMs = undefined;
}

function clearSseRetryTimer(entry: Subscription) {
  clearTimeout(entry.sseRetryTimer);
  entry.sseRetryTimer = undefined;
}

function stopSubscription(entry: Subscription) {
  entry.stopped = true;
  entry.cleanupVisibility?.();
  entry.cleanupVisibility = undefined;
  clearSseRetryTimer(entry);
  closeSse(entry);
  entry.controller.abort();
  clearTimeout(entry.timer);
  entry.timer = undefined;
}

export function clearCameraDebugStreams() {
  readUrls.clear();
  for (const entry of subscriptions.values()) stopSubscription(entry);
  subscriptions.clear();
}

function applyFrameData(
  cameraId: string,
  entry: Subscription,
  data: CameraDebugStream,
  midpointMs: number,
): void {
  // A late response for another camera must never paint this viewport.
  if (data.cameraId && data.cameraId !== cameraId) {
    throw new Error('Camera response mismatch');
  }
  if (data.streamUrl) {
    readUrls.set(cameraId, { url: data.streamUrl, expiresAt: Date.now() + READ_URL_TTL_MS });
  } else {
    forgetCameraRead(cameraId);
  }
  const clockOffsetMs =
    typeof data.serverTime === 'number' && Number.isFinite(data.serverTime)
      ? midpointMs - data.serverTime
      : undefined;
  entry.snapshot = { data, error: false, clockOffsetMs };
}

function notifyListeners(entry: Subscription): void {
  for (const notify of entry.listeners.keys()) notify(entry.snapshot);
}

function createSubscription(cameraId: string): Subscription {
  const current: Subscription = {
    snapshot: cachedRead(cameraId),
    listeners: new Map(),
    sseDisabled: false,
    authDenied: false,
    inFlight: false,
    stopped: false,
    controller: new AbortController(),
    syncTransport: () => {},
  };

  function pauseTransport(): void {
    clearSseRetryTimer(current);
    closeSse(current);
    clearTimeout(current.timer);
    current.timer = undefined;
    current.controller.abort();
    current.controller = new AbortController();
    current.inFlight = false;
  }

  function scheduleSseRecovery(): void {
    if (
      current.stopped ||
      isDocumentHidden() ||
      current.authDenied ||
      current.sseRetryTimer !== undefined
    ) {
      return;
    }
    current.sseRetryTimer = setTimeout(() => {
      current.sseRetryTimer = undefined;
      if (current.stopped || isDocumentHidden() || current.authDenied) return;
      current.sseDisabled = false;
      current.syncTransport();
    }, SSE_RECOVERY_COOLDOWN_MS);
  }

  async function poll(): Promise<void> {
    if (current.stopped || isDocumentHidden() || current.inFlight || current.stopSse) return;
    current.timer = undefined;
    current.inFlight = true;
    const signal = current.controller.signal;
    const startedAt = Date.now();
    try {
      const data = await fetchCameraDebugStream(cameraId, signal);
      if (current.stopped || signal.aborted) return;
      current.authDenied = false;
      applyFrameData(cameraId, current, data, (startedAt + Date.now()) / 2);
    } catch (error) {
      if (current.stopped || signal.aborted) return;
      // Keep an established player on transient API failures. The tracker expires old boxes.
      const denied = error instanceof ApiError && (error.status === 401 || error.status === 403);
      if (denied) {
        current.authDenied = true;
        clearSseRetryTimer(current);
        forgetCameraRead(cameraId);
      }
      current.snapshot = denied
        ? { data: null, error: true }
        : { ...current.snapshot, error: true };
    } finally {
      if (current.controller.signal === signal) current.inFlight = false;
    }
    notifyListeners(current);
    if (!current.stopped && !isDocumentHidden() && !current.stopSse && current.listeners.size > 0) {
      current.timer = setTimeout(
        () => void poll(),
        current.snapshot.error ? ERROR_RETRY_MS : Math.min(...current.listeners.values()),
      );
    }
  }

  function startSse(targetIntervalMs: number): void {
    clearSseRetryTimer(current);
    clearTimeout(current.timer);
    current.timer = undefined;
    closeSse(current);
    current.sseIntervalMs = targetIntervalMs;
    current.stopSse = subscribeCameraDebugStream(cameraId, targetIntervalMs, {
      onFrame: (data) => {
        if (current.stopped || isDocumentHidden()) return;
        try {
          applyFrameData(cameraId, current, data, Date.now());
        } catch {
          current.snapshot = { data: null, error: true };
        }
        notifyListeners(current);
      },
      onError: () => {
        if (current.stopped || isDocumentHidden()) return;
        closeSse(current);
        current.sseDisabled = true;
        scheduleSseRecovery();
        void poll();
      },
    });
  }

  current.syncTransport = (previousInterval?: number, addedInterval?: number) => {
    if (current.stopped || current.listeners.size === 0) return;
    if (isDocumentHidden()) {
      pauseTransport();
      return;
    }
    const targetIntervalMs = Math.min(...current.listeners.values());
    if (!current.sseDisabled && canUseDebugSse()) {
      if (!current.stopSse || current.sseIntervalMs !== targetIntervalMs) {
        startSse(targetIntervalMs);
      }
      return;
    }
    if (!current.inFlight && current.timer === undefined) {
      void poll();
    } else if (
      addedInterval !== undefined &&
      previousInterval !== undefined &&
      addedInterval < previousInterval &&
      current.timer !== undefined &&
      !current.snapshot.error
    ) {
      clearTimeout(current.timer);
      current.timer = undefined;
      void poll();
    }
  };

  if (typeof document !== 'undefined') {
    const onVisibilityChange = () => {
      if (current.stopped) return;
      if (document.hidden) {
        pauseTransport();
      } else {
        current.authDenied = false;
        current.sseDisabled = false;
        clearSseRetryTimer(current);
        current.syncTransport();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    current.cleanupVisibility = () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }

  return current;
}

/** A dashboard tile and its area card share one ordered SSE or fallback polling loop. */
export function subscribeCameraDebug(
  cameraId: string,
  listener: Listener,
  interval = DEBUG_STREAM_POLL_MS,
): () => void {
  let entry = subscriptions.get(cameraId);
  if (!entry) {
    entry = createSubscription(cameraId);
    subscriptions.set(cameraId, entry);
  }
  const current = entry;
  const previousInterval =
    current.listeners.size > 0 ? Math.min(...current.listeners.values()) : undefined;
  current.listeners.set(listener, interval);
  listener(current.snapshot);
  current.syncTransport(previousInterval, interval);

  return () => {
    current.listeners.delete(listener);
    if (current.listeners.size > 0) {
      current.syncTransport();
      return;
    }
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
