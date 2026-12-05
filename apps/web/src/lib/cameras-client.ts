import {
  API_BASE_URL,
  apiFetch,
  apiUpload,
  getAccessToken,
  refreshSessionToken,
  subscribeAccessTokenChange,
} from './api-client';
import type {
  Camera,
  components,
  CameraPreview,
  CameraSourceDetail,
  RtspConnectionTestRequest,
  RtspConnectionTestResult,
  UpdateCameraRequest,
  UpdateCameraSourceRequest,
  UpdateCameraStateRequest,
} from '@/types';

interface ListCamerasResponse {
  data: Camera[];
}

export interface ListCamerasQuery {
  deviceId?: string;
  isEnabled?: boolean;
}

export interface BrowserPublishSession {
  publishUrl: string;
  streamKey: string;
  token: string;
  expiresAt: string;
}

export interface FrigateSyncRetryResponse {
  cameraId: string;
  configVersion: number;
  syncStatus: 'PENDING' | 'SYNCED' | 'FAILED';
}

export type CameraDebugStream = components['schemas']['CameraDebugStream'];

export interface CameraDebugStreamHandlers {
  onFrame: (data: CameraDebugStream) => void;
  onOpen?: () => void;
  onError?: () => void;
}

export function fetchCameraDebugStream(
  cameraId: string,
  signal?: AbortSignal,
): Promise<CameraDebugStream> {
  const path = `/cameras/${encodeURIComponent(cameraId)}/debug-stream`;
  return signal ? apiFetch<CameraDebugStream>(path, { signal }) : apiFetch<CameraDebugStream>(path);
}

const DEBUG_SSE_MAX_RECONNECT_ATTEMPTS = 2;
const DEBUG_SSE_RECONNECT_BASE_MS = 1000;
const DEBUG_SSE_RECONNECT_MAX_MS = 4000;

export function subscribeCameraDebugStream(
  cameraId: string,
  intervalMs: number,
  handlers: CameraDebugStreamHandlers,
): () => void {
  if (typeof window === 'undefined' || typeof window.EventSource !== 'function') {
    return () => {};
  }

  let closed = false;
  let eventSource: EventSource | null = null;
  let activeToken: string | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectAttempts = 0;
  let isRefreshing = false;

  function closeCurrent(): void {
    if (eventSource) {
      eventSource.close();
      eventSource = null;
    }
    activeToken = null;
  }

  function clearReconnect(): void {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function scheduleReconnect(): void {
    if (closed || reconnectTimer) return;
    if (reconnectAttempts >= DEBUG_SSE_MAX_RECONNECT_ATTEMPTS) {
      handlers.onError?.();
      return;
    }
    const delayMs = Math.min(
      DEBUG_SSE_RECONNECT_BASE_MS * 2 ** reconnectAttempts,
      DEBUG_SSE_RECONNECT_MAX_MS,
    );
    reconnectAttempts += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      isRefreshing = true;
      void refreshSessionToken()
        .then((freshToken) => {
          if (closed) return;
          if (freshToken) {
            if (!eventSource || activeToken !== freshToken) {
              connect(freshToken);
            }
          } else {
            handlers.onError?.();
          }
        })
        .finally(() => {
          isRefreshing = false;
        });
    }, delayMs);
  }

  function connect(token: string): void {
    if (closed) return;
    clearReconnect();
    closeCurrent();
    activeToken = token;
    const query = new URLSearchParams({
      token,
      intervalMs: String(intervalMs),
    });
    const url = `${API_BASE_URL}/cameras/${encodeURIComponent(cameraId)}/debug-stream/sse?${query.toString()}`;
    const next = new EventSource(url);
    next.addEventListener('debug.frame', (message: MessageEvent) => {
      if (closed || eventSource !== next) return;
      reconnectAttempts = 0;
      try {
        const parsed = JSON.parse(String(message.data)) as CameraDebugStream;
        handlers.onFrame(parsed);
      } catch {
        // Ignore malformed SSE payload
      }
    });
    next.addEventListener('open', () => {
      if (!closed && eventSource === next) {
        reconnectAttempts = 0;
        handlers.onOpen?.();
      }
    });
    next.addEventListener('error', () => {
      if (closed || eventSource !== next) return;
      closeCurrent();
      scheduleReconnect();
    });
    eventSource = next;
  }

  const initialToken = getAccessToken();
  if (initialToken) {
    connect(initialToken);
  } else {
    handlers.onError?.();
  }

  const unsubscribeToken = subscribeAccessTokenChange((nextToken) => {
    if (closed) return;
    if (!nextToken) {
      clearReconnect();
      closeCurrent();
      return;
    }
    if (!isRefreshing) reconnectAttempts = 0;
    connect(nextToken);
  });

  return () => {
    closed = true;
    unsubscribeToken();
    clearReconnect();
    closeCurrent();
  };
}

/**
 * Lấy danh sách camera từ Orchestrator.
 */
export async function fetchCameras(
  query?: ListCamerasQuery,
  signal?: AbortSignal,
): Promise<Camera[]> {
  const params = new URLSearchParams();
  if (query?.deviceId) params.append('deviceId', query.deviceId);
  if (query?.isEnabled !== undefined) params.append('isEnabled', String(query.isEnabled));

  const qs = params.toString() ? `?${params.toString()}` : '';
  const res = await apiFetch<ListCamerasResponse>(`/cameras${qs}`, signal ? { signal } : undefined);
  return Array.isArray(res.data) ? res.data : [];
}

/**
 * Lấy chi tiết một camera theo ID.
 */
export function fetchCamera(cameraId: string): Promise<Camera> {
  return apiFetch<Camera>(`/cameras/${encodeURIComponent(cameraId)}`);
}

/**
 * Bật hoặc tắt camera (desired state).
 */
export function updateCameraState(cameraId: string, isEnabled: boolean): Promise<Camera> {
  const payload: UpdateCameraStateRequest = { isEnabled };
  return apiFetch<Camera>(`/cameras/${encodeURIComponent(cameraId)}/state`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

/**
 * Cập nhật cấu hình thông số camera (chỉ ADMIN).
 */
export function updateCamera(cameraId: string, data: UpdateCameraRequest): Promise<Camera> {
  return apiFetch<Camera>(`/cameras/${encodeURIComponent(cameraId)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
}

/**
 * Xóa camera khỏi hệ thống (chỉ ADMIN).
 */
export function deleteCamera(cameraId: string): Promise<void> {
  return apiFetch<void>(`/cameras/${encodeURIComponent(cameraId)}`, {
    method: 'DELETE',
  });
}

/**
 * Lấy URL snapshot preview hiện tại của camera.
 */
export function fetchCameraSnapshot(cameraId: string): Promise<CameraPreview> {
  return apiFetch<CameraPreview>(`/cameras/${encodeURIComponent(cameraId)}/snapshot`);
}

/**
 * Lấy chi tiết nguồn phát của camera (RTSP, Webcam hoặc Video file).
 */
export function fetchCameraSource(cameraId: string): Promise<CameraSourceDetail> {
  return apiFetch<CameraSourceDetail>(`/cameras/${encodeURIComponent(cameraId)}/source`);
}

/**
 * Cập nhật cấu hình nguồn phát của camera.
 */
export function updateCameraSource(
  cameraId: string,
  data: UpdateCameraSourceRequest,
): Promise<CameraSourceDetail> {
  return apiFetch<CameraSourceDetail>(`/cameras/${encodeURIComponent(cameraId)}/source`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
}

export function testRtspConnection(
  cameraId: string,
  data: RtspConnectionTestRequest,
): Promise<RtspConnectionTestResult> {
  return apiFetch<RtspConnectionTestResult>(
    `/cameras/${encodeURIComponent(cameraId)}/source/test`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    },
  );
}

export function uploadCameraVideo(
  cameraId: string,
  file: File,
  loop: boolean,
  onProgress?: (progressPercent: number) => void,
): Promise<CameraSourceDetail> {
  const formData = new FormData();
  formData.append('file', file);
  formData.append('loop', String(loop));
  return apiUpload<CameraSourceDetail>(
    `/cameras/${encodeURIComponent(cameraId)}/source/video`,
    formData,
    onProgress,
  );
}

export function deleteCameraVideo(cameraId: string): Promise<void> {
  return apiFetch<void>(`/cameras/${encodeURIComponent(cameraId)}/source/video`, {
    method: 'DELETE',
  });
}

/**
 * Cấp phiên publish WebRTC/WHIP cho webcam trình duyệt.
 */
export function createBrowserPublishSession(cameraId: string): Promise<BrowserPublishSession> {
  return apiFetch<BrowserPublishSession>(
    `/cameras/${encodeURIComponent(cameraId)}/source/browser-session`,
    {
      method: 'POST',
    },
  );
}

export function revokeBrowserPublishSession(cameraId: string): Promise<void> {
  return apiFetch<void>(`/cameras/${encodeURIComponent(cameraId)}/source/browser-session`, {
    method: 'DELETE',
  });
}

/**
 * Thử lại đồng bộ cấu hình camera xuống Frigate.
 */
export function retryFrigateSync(cameraId: string): Promise<FrigateSyncRetryResponse> {
  return apiFetch<FrigateSyncRetryResponse>(
    `/cameras/${encodeURIComponent(cameraId)}/frigate-sync/retry`,
    {
      method: 'POST',
    },
  );
}

export interface CameraZone {
  id: string;
  cameraId: string;
  name: string;
  slug: string;
  zoneType: 'RESTRICTED' | 'REST_AREA' | 'NORMAL';
  polygon: number[][];
  isEnabled: boolean;
}

/**
 * Lấy danh sách vùng giám sát (Zones) của camera.
 */
export async function fetchCameraZones(cameraId: string): Promise<CameraZone[]> {
  try {
    const res = await apiFetch<{ data: CameraZone[] }>(
      `/cameras/${encodeURIComponent(cameraId)}/zones`,
    );
    return Array.isArray(res.data) ? res.data : [];
  } catch {
    return [];
  }
}
