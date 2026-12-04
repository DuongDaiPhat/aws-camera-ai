'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Camera } from '@/types';
import { fetchCameras, updateCameraState } from '@/lib/cameras-client';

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

type CameraCountListener = (count: number) => void;
const cameraCountListeners = new Set<CameraCountListener>();
let latestCameraCount: { scope?: string; value: number } | null = null;
const cameraStateListeners = new Set<(camera: Camera) => void>();

function publishCameraCount(count: number, scopeKey?: string): void {
  latestCameraCount = { scope: scopeKey, value: count };
  for (const listener of cameraCountListeners) listener(count);
}

/** Keep navigation camera count aligned immediately with the live /cameras list. */
export function useLiveCameraCount(fallback?: number, scopeKey?: string): number | undefined {
  const [liveCount, setLiveCount] = useState<{ scope?: string; value: number } | null>(() =>
    latestCameraCount && latestCameraCount.scope === scopeKey ? latestCameraCount : null,
  );

  useEffect(() => {
    const onCount: CameraCountListener = (count) => {
      latestCameraCount = { scope: scopeKey, value: count };
      setLiveCount({ scope: scopeKey, value: count });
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
  cameras: Camera[];
  setCameras: React.Dispatch<React.SetStateAction<Camera[]>>;
  setToggleLoadingMap: React.Dispatch<React.SetStateAction<Record<string, boolean>>>;
  setError: React.Dispatch<React.SetStateAction<string | null>>;
}

async function executeCameraToggle(params: ToggleParams): Promise<boolean> {
  const { cameraId, desiredState, cameras, setCameras, setToggleLoadingMap, setError } = params;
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
    setCameras((prev) => prev.map((c) => (c.id === cameraId ? updated : c)));
    for (const listener of cameraStateListeners) listener(updated);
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
  { active = true, pollMs = 2000 }: { active?: boolean; pollMs?: number } = {},
): UseCamerasReturn {
  const [cameras, setCameras] = useState<Camera[]>([]);
  const [selectedCameraId, setSelectedCameraId] = useState<string | null>(initialCameraId ?? null);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [toggleLoadingMap, setToggleLoadingMap] = useState<Record<string, boolean>>({});

  const refreshCameras = useCallback(async (showLoading: boolean, signal?: AbortSignal) => {
    if (showLoading) setIsLoading(true);
    setError(null);
    try {
      const data = await fetchCameras(undefined, signal);
      if (signal?.aborted) return;
      setCameras(data);
      publishCameraCount(data.length);
      setSelectedCameraId((current) => current ?? data[0]?.id ?? null);
    } catch (err) {
      if (!signal?.aborted) {
        setError(err instanceof Error ? err.message : 'Không thể tải danh sách camera');
      }
    } finally {
      if (!signal?.aborted) setIsLoading(false);
    }
  }, []);

  const loadCameras = useCallback(async () => refreshCameras(true), [refreshCameras]);

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    void refreshCameras(false, controller.signal);
    const refreshTimer = setInterval(() => void refreshCameras(false, controller.signal), pollMs);
    return () => {
      controller.abort();
      clearInterval(refreshTimer);
    };
  }, [active, pollMs, refreshCameras]);

  useEffect(() => {
    const onChange = (updated: Camera) =>
      setCameras((previous) =>
        previous.map((camera) => (camera.id === updated.id ? updated : camera)),
      );
    cameraStateListeners.add(onChange);
    return () => {
      cameraStateListeners.delete(onChange);
    };
  }, []);

  const selectedCamera = useMemo(() => {
    return cameras.find((c) => c.id === selectedCameraId) ?? cameras[0] ?? null;
  }, [cameras, selectedCameraId]);

  const toggleCamera = useCallback(
    (id: string, desired?: boolean) =>
      executeCameraToggle({
        cameraId: id,
        desiredState: desired,
        cameras,
        setCameras,
        setToggleLoadingMap,
        setError,
      }),
    [cameras],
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
