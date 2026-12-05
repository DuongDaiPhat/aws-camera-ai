'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Camera } from '@/types';
import { fetchCameras, updateCameraState } from '@/lib/cameras-client';
import { ApiError } from '@/lib/api-client';
import { forgetCameraRead } from '@/components/cameras/live/use-camera-debug-stream';

export interface UseCamerasReturn {
  cameras: Camera[];
  selectedCameraId: string | null;
  selectedCamera: Camera | null;
  isLoading: boolean;
  error: string | null;
  toggleLoadingMap: Record<string, boolean>;
  loadCameras: () => Promise<void>;
  selectCamera: (cameraId: string) => void;
  toggleCamera: (cameraId: string, desiredState?: boolean) => Promise<boolean>;
}

type CameraCountListener = (count: number, scopeKey?: string) => void;
const cameraCountListeners = new Set<CameraCountListener>();
let latestCameraCount: { scope?: string; value: number } | null = null;
const cameraStateListeners = new Set<(camera: Camera, userId?: string) => void>();
const CAMERA_LIST_TTL_MS = 30_000;
const NO_CAMERAS: Camera[] = [];
let cameraListCache: { userId: string; cameras: Camera[]; expiresAt: number } | undefined;

export function clearCameraListCache() {
  cameraListCache = undefined;
  latestCameraCount = null;
}

function publishCameraCount(count: number, scopeKey?: string): void {
  latestCameraCount = { scope: scopeKey, value: count };
  for (const listener of cameraCountListeners) listener(count, scopeKey);
}

/** Keep navigation camera count aligned immediately with the live /cameras list. */
export function useLiveCameraCount(fallback?: number, scopeKey?: string): number | undefined {
  const [liveCount, setLiveCount] = useState<{ scope?: string; value: number } | null>(() =>
    latestCameraCount && latestCameraCount.scope === scopeKey ? latestCameraCount : null,
  );

  useEffect(() => {
    const onCount: CameraCountListener = (count, scope) => {
      if (scope === scopeKey) setLiveCount({ scope, value: count });
    };
    cameraCountListeners.add(onCount);
    return () => {
      cameraCountListeners.delete(onCount);
    };
  }, [scopeKey]);

  return liveCount && liveCount.scope === scopeKey ? liveCount.value : fallback;
}

interface ToggleParams {
  cameraId: string;
  desiredState?: boolean;
  userId?: string;
  cameras: Camera[];
  setCameras: React.Dispatch<React.SetStateAction<Camera[]>>;
  setToggleLoadingMap: React.Dispatch<React.SetStateAction<Record<string, boolean>>>;
  setError: React.Dispatch<React.SetStateAction<string | null>>;
}

async function executeCameraToggle(params: ToggleParams): Promise<boolean> {
  const { cameraId, desiredState, userId, cameras, setCameras, setToggleLoadingMap, setError } =
    params;
  const current = cameras.find((c) => c.id === cameraId);
  if (!current) return false;
  const target = desiredState !== undefined ? desiredState : !current.isEnabled;

  setCameras((prev) =>
    prev.map((c) =>
      c.id === cameraId
        ? { ...c, isEnabled: target, runtimeStatus: target ? 'STARTING' : 'DISABLED' }
        : c,
    ),
  );
  setToggleLoadingMap((prev) => ({ ...prev, [cameraId]: true }));
  setError(null);

  try {
    const updated = await updateCameraState(cameraId, target);
    if (!updated.isEnabled) forgetCameraRead(cameraId);
    const cached = cameraListCache;
    if (cached && cached.userId === userId) {
      cached.cameras = cached.cameras.map((camera) => (camera.id === cameraId ? updated : camera));
    }
    setCameras((prev) => prev.map((c) => (c.id === cameraId ? updated : c)));
    for (const listener of cameraStateListeners) listener(updated, userId);
    return true;
  } catch (err) {
    setCameras((prev) => prev.map((c) => (c.id === cameraId ? current : c)));
    setError(err instanceof Error ? err.message : 'Cập nhật trạng thái camera thất bại');
    return false;
  } finally {
    setToggleLoadingMap((prev) => {
      const next = { ...prev };
      delete next[cameraId];
      return next;
    });
  }
}

export function useCameras(
  initialCameraId?: string,
  {
    active = true,
    pollMs = 5000,
    userId,
  }: { active?: boolean; pollMs?: number; userId?: string } = {},
): UseCamerasReturn {
  const [list, setList] = useState<{ userId?: string; cameras: Camera[] }>();
  const currentUser = useRef(userId);
  currentUser.current = userId;
  const cached = cameraListCache;
  const warm = Boolean(cached && cached.userId === userId && cached.expiresAt > Date.now());
  const cameras =
    list && list.userId === userId ? list.cameras : warm ? cached!.cameras : NO_CAMERAS;
  const setCameras = useCallback<React.Dispatch<React.SetStateAction<Camera[]>>>(
    (next) => {
      if (currentUser.current !== userId) return;
      setList((previous) => {
        const fallback = cameraListCache?.userId === userId ? cameraListCache?.cameras : undefined;
        const before =
          previous && previous.userId === userId ? previous.cameras : (fallback ?? NO_CAMERAS);
        return { userId, cameras: typeof next === 'function' ? next(before) : next };
      });
    },
    [userId],
  );
  const [selectedCameraId, setSelectedCameraId] = useState<string | null>(initialCameraId ?? null);
  const [loading, setLoading] = useState<{ userId?: string; value: boolean }>();
  const isLoading = loading && loading.userId === userId ? loading.value : !warm;
  const [error, setError] = useState<string | null>(null);
  const [toggleLoadingMap, setToggleLoadingMap] = useState<Record<string, boolean>>({});

  const refreshCameras = useCallback(
    async (showLoading: boolean, signal?: AbortSignal) => {
      if (showLoading) setLoading({ userId, value: true });
      setError(null);
      const isCurrent = () => !signal?.aborted && currentUser.current === userId;
      try {
        const data = await fetchCameras(undefined, signal);
        if (!isCurrent()) return;
        if (userId)
          cameraListCache = { userId, cameras: data, expiresAt: Date.now() + CAMERA_LIST_TTL_MS };
        for (const camera of data) if (!camera.isEnabled) forgetCameraRead(camera.id);
        setCameras(data);
        publishCameraCount(data.length, userId);
        setSelectedCameraId((current) => current ?? data[0]?.id ?? null);
      } catch (err) {
        if (!isCurrent()) return;
        if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
          if (cameraListCache?.userId === userId) clearCameraListCache();
          setCameras(NO_CAMERAS);
        }
        setError(err instanceof Error ? err.message : 'Không thể tải danh sách camera');
      } finally {
        if (isCurrent()) setLoading({ userId, value: false });
      }
    },
    [setCameras, userId],
  );

  const loadCameras = useCallback(async () => refreshCameras(true), [refreshCameras]);

  useEffect(() => {
    if (!active) return;
    let pending: AbortController | undefined;
    const refreshVisible = () => {
      if (document.hidden) {
        pending?.abort();
        pending = undefined;
      } else if (!pending) {
        const current = new AbortController();
        pending = current;
        void refreshCameras(false, current.signal).finally(() => {
          if (pending === current) pending = undefined;
        });
      }
    };
    refreshVisible();
    const refreshTimer = setInterval(refreshVisible, pollMs);
    document.addEventListener('visibilitychange', refreshVisible);
    return () => {
      pending?.abort();
      clearInterval(refreshTimer);
      document.removeEventListener('visibilitychange', refreshVisible);
    };
  }, [active, pollMs, refreshCameras]);

  useEffect(() => {
    const onChange = (updated: Camera, owner?: string) => {
      if (owner !== userId) return;
      setCameras((previous) =>
        previous.map((camera) => (camera.id === updated.id ? updated : camera)),
      );
    };
    cameraStateListeners.add(onChange);
    return () => {
      cameraStateListeners.delete(onChange);
    };
  }, [setCameras, userId]);

  const selectedCamera = useMemo(() => {
    return cameras.find((c) => c.id === selectedCameraId) ?? cameras[0] ?? null;
  }, [cameras, selectedCameraId]);

  const toggleCamera = useCallback(
    (id: string, desired?: boolean) =>
      executeCameraToggle({
        cameraId: id,
        desiredState: desired,
        userId,
        cameras,
        setCameras,
        setToggleLoadingMap,
        setError,
      }),
    [cameras, setCameras, userId],
  );

  return {
    cameras,
    selectedCameraId,
    selectedCamera,
    isLoading,
    error,
    toggleLoadingMap,
    loadCameras,
    selectCamera: setSelectedCameraId,
    toggleCamera,
  };
}
