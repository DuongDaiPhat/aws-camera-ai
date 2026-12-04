import { useCallback, useEffect, useState } from 'react';
import { revokeBrowserPublishSession } from '@/lib/cameras-client';
import { prepareWebcamCapture } from './webcam-capture';
import { publishWebcam } from './webcam-publish';

export type WebcamFacingMode = 'user' | 'environment';
const MAX_RECOVERY_ATTEMPTS = 3;
const RECOVERY_BACKOFF_MS = 1000;

export interface WebcamSessionState {
  cameraId: string;
  stream: MediaStream | null;
  pc: RTCPeerConnection | null;
  deviceId: string;
  facingMode?: WebcamFacingMode;
  isPreviewing: boolean;
  isPublishing: boolean;
  isStarting: boolean;
  error: string | null;
  captureKey: symbol;
  publishAbort?: AbortController;
  releasePublisher?: () => void;
}

// The publisher belongs to the browser session, never to a page or video reader.
interface WebcamStore {
  sessions: Map<string, WebcamSessionState>;
  listeners: Map<string, Set<(session: WebcamSessionState) => void>>;
  unloadAttached: boolean;
}
const browser = globalThis as typeof globalThis & { __cameraAiWebcams?: WebcamStore };
const store: WebcamStore = (browser.__cameraAiWebcams ??= {
  sessions: new Map(),
  listeners: new Map(),
  unloadAttached: false,
});
const { sessions, listeners } = store;

function getOrCreateSession(cameraId: string): WebcamSessionState {
  let session = sessions.get(cameraId);
  if (!session) {
    session = {
      cameraId,
      stream: null,
      pc: null,
      deviceId: '',
      isPreviewing: false,
      isPublishing: false,
      isStarting: false,
      error: null,
      captureKey: Symbol(),
    };
    sessions.set(cameraId, session);
  }
  return session;
}

export function getWebcamSession(cameraId: string): WebcamSessionState {
  return getOrCreateSession(cameraId);
}

function updateSession(cameraId: string, patch: Partial<WebcamSessionState>): WebcamSessionState {
  const current = getOrCreateSession(cameraId);
  const next: WebcamSessionState = { ...current, ...patch };
  sessions.set(cameraId, next);
  const subs = listeners.get(cameraId);
  if (subs) {
    subs.forEach((cb) => cb(next));
  }
  return next;
}

export function subscribeWebcamSession(
  cameraId: string,
  callback: (session: WebcamSessionState) => void,
): () => void {
  let set = listeners.get(cameraId);
  if (!set) {
    set = new Set();
    listeners.set(cameraId, set);
  }
  set.add(callback);
  return () => {
    set?.delete(callback);
  };
}

export function setWebcamDeviceId(cameraId: string, deviceId: string): void {
  updateSession(cameraId, { deviceId, facingMode: undefined });
}

export function webcamCaptureIssue(): string | null {
  if (typeof window === 'undefined') return null;
  if (window.isSecureContext === false) {
    return 'Hãy mở Argus AI qua HTTPS để dùng camera trên thiết bị này.';
  }
  if (!navigator.mediaDevices?.getUserMedia) return 'Trình duyệt này chưa hỗ trợ truy cập webcam.';
  return null;
}

export async function openWebcamStream(
  deviceId: string,
  facingMode?: WebcamFacingMode,
): Promise<MediaStream> {
  const issue = webcamCaptureIssue();
  if (issue) throw new Error(issue);
  const videoConstraints: MediaTrackConstraints = {
    width: { ideal: 1280 },
    height: { ideal: 720 },
    ...(facingMode ? { facingMode: { ideal: facingMode } } : { aspectRatio: { ideal: 16 / 9 } }),
    ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
  };
  return navigator.mediaDevices.getUserMedia({ video: videoConstraints });
}

export async function startWebcamPreview(
  cameraId: string,
  deviceId?: string,
): Promise<MediaStream> {
  const current = getOrCreateSession(cameraId);
  const targetDeviceId = deviceId !== undefined ? deviceId : current.deviceId;
  updateSession(cameraId, { error: null, deviceId: targetDeviceId });

  try {
    let stream = current.stream;
    if (!stream || !stream.active) {
      stream = await openWebcamStream(
        targetDeviceId,
        targetDeviceId ? undefined : current.facingMode,
      );
    }
    if (sessions.get(cameraId)?.captureKey !== current.captureKey) {
      stream.getTracks().forEach((track) => track.stop());
      throw new DOMException('Yêu cầu mở camera đã dừng', 'AbortError');
    }
    updateSession(cameraId, { stream, isPreviewing: true, error: null });
    return stream;
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Không thể truy cập webcam';
    if (sessions.get(cameraId)?.captureKey === current.captureKey) {
      updateSession(cameraId, { error: msg });
    }
    throw err;
  }
}

function canRecoverWebcam() {
  return document.visibilityState === 'visible' && navigator.onLine !== false;
}

function waitForWebcamRetry(attempt: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    let backoffElapsed = false;
    function finish(retry: boolean) {
      clearTimeout(timer);
      window.removeEventListener('online', check);
      document.removeEventListener('visibilitychange', check);
      signal.removeEventListener('abort', cancel);
      resolve(retry);
    }
    const check = () => {
      if (backoffElapsed && canRecoverWebcam()) finish(true);
    };
    const cancel = () => finish(false);
    const timer = setTimeout(
      () => {
        backoffElapsed = true;
        check();
      },
      RECOVERY_BACKOFF_MS * 2 ** (attempt - 1),
    );
    window.addEventListener('online', check);
    document.addEventListener('visibilitychange', check);
    signal.addEventListener('abort', cancel, { once: true });
  });
}

function monitorWebcamPublication(pc: RTCPeerConnection, stream: MediaStream, recover: () => void) {
  const track = stream.getVideoTracks?.()[0];
  let retry: ReturnType<typeof setTimeout> | undefined;
  let wakeLock: WakeLockSentinel | undefined;
  let wakeLockPending = false;
  let disposed = false;

  async function keepScreenOn() {
    if (
      disposed ||
      wakeLockPending ||
      (wakeLock && !wakeLock.released) ||
      !window.matchMedia?.('(pointer: coarse)').matches ||
      !navigator.wakeLock
    )
      return;
    wakeLockPending = true;
    try {
      const lock = await navigator.wakeLock.request('screen');
      if (disposed) await lock.release();
      else wakeLock = lock;
    } catch {
      // A browser may refuse the wake lock without disrupting the webcam.
    } finally {
      wakeLockPending = false;
    }
  }

  function checkPublication() {
    clearTimeout(retry);
    if (disposed || !canRecoverWebcam()) return;
    if (track?.readyState === 'ended' || !stream.active || pc.connectionState === 'failed') {
      recover();
    } else if (pc.connectionState === 'disconnected') {
      retry = setTimeout(() => {
        if (canRecoverWebcam() && pc.connectionState === 'disconnected') recover();
      }, 3000);
    }
    void keepScreenOn();
  }

  pc.addEventListener('connectionstatechange', checkPublication);
  track?.addEventListener?.('ended', checkPublication);
  document.addEventListener('visibilitychange', checkPublication);
  window.addEventListener('online', checkPublication);
  if (document.visibilityState === 'visible') void keepScreenOn();
  return () => {
    disposed = true;
    clearTimeout(retry);
    pc.removeEventListener?.('connectionstatechange', checkPublication);
    track?.removeEventListener?.('ended', checkPublication);
    document.removeEventListener('visibilitychange', checkPublication);
    window.removeEventListener('online', checkPublication);
    if (wakeLock && !wakeLock.released) void wakeLock.release().catch(() => undefined);
  };
}

export async function startWebcamPublish(
  cameraId: string,
  onSourceUpdated?: () => void,
  recoveryAttempt = 0,
): Promise<void> {
  const current = getOrCreateSession(cameraId);
  if (
    current.isStarting ||
    (current.isPublishing &&
      current.pc &&
      current.pc.connectionState !== 'closed' &&
      current.pc.connectionState !== 'failed')
  )
    return;
  const controller = new AbortController();
  updateSession(cameraId, { isStarting: true, error: null, publishAbort: controller });
  const isCurrent = () => sessions.get(cameraId)?.captureKey === current.captureKey;
  let releaseCapture: (() => void) | undefined;
  let retrying = false;

  try {
    let stream = current.stream;
    if (!stream || !stream.active) {
      stream = await startWebcamPreview(cameraId, current.deviceId);
    }
    const capture = await prepareWebcamCapture(
      stream,
      Boolean(current.facingMode) || Boolean(window.matchMedia?.('(pointer: coarse)').matches),
    );
    releaseCapture = capture.release;
    if (!isCurrent()) {
      capture.release();
      return;
    }
    const pc = await publishWebcam(cameraId, capture.stream, {
      reconnect: recoveryAttempt > 0,
      signal: controller.signal,
    });
    if (!isCurrent()) {
      pc.close();
      capture.release();
      return;
    }
    const rawStream = stream;
    const startedAt = Date.now();
    function recover() {
      const session = sessions.get(cameraId);
      if (session?.pc !== pc) return;
      const attempt = Date.now() - startedAt < 30_000 ? recoveryAttempt + 1 : 1;
      if (attempt > MAX_RECOVERY_ATTEMPTS) {
        updateSession(cameraId, { error: 'Không thể nối lại webcam. Hãy thử truyền phát lại.' });
        void stopWebcamSession(cameraId);
        return;
      }
      session.releasePublisher?.();
      pc.close();
      const needsCapture =
        !rawStream.active || rawStream.getVideoTracks?.()[0]?.readyState === 'ended';
      if (needsCapture) rawStream.getTracks().forEach((track) => track.stop());
      updateSession(cameraId, {
        pc: null,
        releasePublisher: undefined,
        isPublishing: false,
        isStarting: false,
        stream: needsCapture ? null : rawStream,
        isPreviewing: !needsCapture,
      });
      void startWebcamPublish(cameraId, onSourceUpdated, attempt).catch(() => undefined);
    }
    const stopMonitoring = monitorWebcamPublication(pc, rawStream, recover);
    updateSession(cameraId, {
      pc,
      isPublishing: true,
      releasePublisher: () => {
        stopMonitoring();
        capture.release();
      },
    });
    capture.watchOrientation?.(pc, recover);
  } catch (err) {
    releaseCapture?.();
    if (!isCurrent()) return;
    if (recoveryAttempt > 0 && recoveryAttempt < MAX_RECOVERY_ATTEMPTS) {
      if (!(await waitForWebcamRetry(recoveryAttempt, controller.signal)) || !isCurrent()) return;
      retrying = true;
      updateSession(cameraId, { isStarting: false });
      return startWebcamPublish(cameraId, onSourceUpdated, recoveryAttempt + 1);
    }
    const msg = err instanceof Error ? err.message : 'Lỗi truyền phát WHIP';
    updateSession(cameraId, { error: msg });
    void stopWebcamSession(cameraId);
    throw err;
  } finally {
    if (isCurrent() && sessions.get(cameraId)?.publishAbort === controller) {
      updateSession(cameraId, { isStarting: false, publishAbort: undefined });
    }
    if (!retrying && sessions.has(cameraId)) onSourceUpdated?.();
  }
}

export async function stopWebcamSession(cameraId: string): Promise<void> {
  const session = sessions.get(cameraId);
  if (!session) return;

  const hadPublisher = session.pc !== null;
  session.publishAbort?.abort();
  session.releasePublisher?.();
  if (session.pc) {
    session.pc.close();
  }
  if (session.stream) {
    session.stream.getTracks().forEach((track) => track.stop());
  }
  updateSession(cameraId, {
    stream: null,
    pc: null,
    isPreviewing: false,
    isPublishing: false,
    isStarting: false,
    captureKey: Symbol(),
    publishAbort: undefined,
    releasePublisher: undefined,
  });

  if (hadPublisher) {
    try {
      await revokeBrowserPublishSession(cameraId);
    } catch {
      console.warn(`Không thể thu hồi phiên truyền phát webcam cho camera: ${cameraId}`);
    }
  }
}

export function stopAllWebcamSessions(): void {
  for (const [cameraId, session] of sessions.entries()) {
    session.publishAbort?.abort();
    session.releasePublisher?.();
    if (session.pc) {
      session.pc.close();
    }
    if (session.stream) {
      session.stream.getTracks().forEach((t) => t.stop());
    }
    if (session.pc) void revokeBrowserPublishSession(cameraId).catch(() => undefined);
  }
  sessions.clear();
}

if (typeof window !== 'undefined' && !store.unloadAttached) {
  store.unloadAttached = true;
  window.addEventListener('beforeunload', () => {
    stopAllWebcamSessions();
  });
}

export function useWebcamSession(cameraId: string) {
  const [session, setSession] = useState<WebcamSessionState>(() => getWebcamSession(cameraId));

  useEffect(() => {
    setSession(getWebcamSession(cameraId));
    const unsubscribe = subscribeWebcamSession(cameraId, (updated) => {
      setSession(updated);
    });
    return unsubscribe;
  }, [cameraId]);

  const startPreview = useCallback(
    (deviceId?: string) => startWebcamPreview(cameraId, deviceId),
    [cameraId],
  );

  const startPublish = useCallback(
    (onSourceUpdated?: () => void) => startWebcamPublish(cameraId, onSourceUpdated),
    [cameraId],
  );

  const stop = useCallback(() => stopWebcamSession(cameraId), [cameraId]);

  const setDeviceId = useCallback(
    (deviceId: string) => setWebcamDeviceId(cameraId, deviceId),
    [cameraId],
  );
  const setFacingMode = useCallback(
    (facingMode: WebcamFacingMode) => updateSession(cameraId, { deviceId: '', facingMode }),
    [cameraId],
  );

  return {
    ...session,
    startPreview,
    startPublish,
    stop,
    setDeviceId,
    setFacingMode,
  };
}
