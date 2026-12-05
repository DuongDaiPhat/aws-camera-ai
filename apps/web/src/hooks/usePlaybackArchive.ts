'use client';
import { useEffect, useState } from 'react';
import { listPlaybackCameras, getRecordingDay, getRecordingClip } from '@/lib/playback-client';
import type { PlaybackCamera, RecordingDay, RecordingSegment } from '@/types';
import { clearRecordingDaysCache } from './useRecordingDays';

const PLAYBACK_CAMERAS_TTL_MS = 30_000;
const PLAYBACK_CLIP_TTL_MS = 5 * 60 * 1000;
const MAX_CACHED_CLIPS = 6;

interface CachedPlaybackClip {
  url: string;
  expiresAt: number;
}

let playbackCamerasCache: { cameras: PlaybackCamera[]; expiresAt: number } | undefined;
const playbackClipCache = new Map<string, CachedPlaybackClip>();

const message = (error: unknown) =>
  error instanceof Error ? error.message : 'Không thể tải bản ghi. Vui lòng thử lại.';

function clipCacheKey(cameraId: string, segment: RecordingSegment): string {
  return `${cameraId}:${segment.id}:${segment.startAt}:${segment.endAt}`;
}

function peekCachedClipUrl(cacheKey: string): string {
  const entry = playbackClipCache.get(cacheKey);
  if (!entry || entry.expiresAt <= Date.now()) return '';
  return entry.url;
}

function readCachedClipUrl(cacheKey: string): string {
  const entry = playbackClipCache.get(cacheKey);
  if (!entry) return '';
  if (entry.expiresAt <= Date.now()) {
    URL.revokeObjectURL(entry.url);
    playbackClipCache.delete(cacheKey);
    return '';
  }
  playbackClipCache.delete(cacheKey);
  playbackClipCache.set(cacheKey, entry);
  return entry.url;
}

function evictCachedClip(cacheKey: string): void {
  const existing = playbackClipCache.get(cacheKey);
  if (!existing) return;
  URL.revokeObjectURL(existing.url);
  playbackClipCache.delete(cacheKey);
}

function storeCachedClipUrl(cacheKey: string, url: string): void {
  const existing = playbackClipCache.get(cacheKey);
  if (existing && existing.url !== url) {
    URL.revokeObjectURL(existing.url);
  }
  playbackClipCache.delete(cacheKey);
  playbackClipCache.set(cacheKey, { url, expiresAt: Date.now() + PLAYBACK_CLIP_TTL_MS });
  while (playbackClipCache.size > MAX_CACHED_CLIPS) {
    const oldest = playbackClipCache.entries().next().value;
    if (!oldest) break;
    URL.revokeObjectURL(oldest[1].url);
    playbackClipCache.delete(oldest[0]);
  }
}

export function clearPlaybackCache(): void {
  for (const entry of playbackClipCache.values()) {
    URL.revokeObjectURL(entry.url);
  }
  playbackClipCache.clear();
  playbackCamerasCache = undefined;
  clearRecordingDaysCache();
}

export function usePlaybackCameras(revision: number) {
  const initialWarm =
    revision === 0 && playbackCamerasCache && playbackCamerasCache.expiresAt > Date.now()
      ? playbackCamerasCache.cameras
      : undefined;
  const [cameras, setCameras] = useState<PlaybackCamera[]>(() => initialWarm ?? []);
  const [cameraId, setCameraId] = useState(() => initialWarm?.[0]?.id ?? '');
  const [cameraError, setCameraError] = useState('');
  const [camerasLoading, setCamerasLoading] = useState(() => !initialWarm);

  useEffect(() => {
    if (revision === 0 && playbackCamerasCache && playbackCamerasCache.expiresAt > Date.now()) {
      const cachedCameras = playbackCamerasCache.cameras;
      setCameras(cachedCameras);
      setCameraId((old) =>
        cachedCameras.some((c) => c.id === old) ? old : (cachedCameras[0]?.id ?? ''),
      );
      setCameraError('');
      setCamerasLoading(false);
      return;
    }

    const controller = new AbortController();
    setCamerasLoading(true);
    setCameraError('');
    listPlaybackCameras(controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return;
        playbackCamerasCache = {
          cameras: result.data,
          expiresAt: Date.now() + PLAYBACK_CAMERAS_TTL_MS,
        };
        setCameras(result.data);
        setCameraId((old) =>
          result.data.some((c) => c.id === old) ? old : (result.data[0]?.id ?? ''),
        );
      })
      .catch((reason) => {
        if (!controller.signal.aborted) setCameraError(message(reason));
      })
      .finally(() => {
        if (!controller.signal.aborted) setCamerasLoading(false);
      });
    return () => controller.abort();
  }, [revision]);

  return { cameras, cameraId, setCameraId, cameraError, camerasLoading };
}

export function usePlaybackArchive(date: string) {
  const [revision, setRevision] = useState(0);
  const { cameras, cameraId, setCameraId, cameraError, camerasLoading } =
    usePlaybackCameras(revision);
  const [day, setDay] = useState<RecordingDay | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    setDay(null);
    setError('');
    if (!cameraId) {
      setLoading(false);
      return () => controller.abort();
    }
    setLoading(true);
    getRecordingDay(cameraId, date, controller.signal)
      .then((result) => {
        if (!controller.signal.aborted) setDay(result);
      })
      .catch((reason) => {
        if (!controller.signal.aborted) setError(message(reason));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [cameraId, date, revision]);

  // Hide the old day synchronously during a camera/date transition, before effects run.
  const currentDay = day?.cameraId === cameraId && day.date === date ? day : null;
  return {
    cameras,
    cameraId,
    setCameraId,
    day: currentDay,
    loading: loading || camerasLoading,
    error: cameraError || error,
    retry: () => setRevision((n) => n + 1),
  };
}

export function usePlaybackClip(
  cameraId: string,
  segment: RecordingSegment | null,
  options?: { keepCached?: boolean },
) {
  const keepCached = options?.keepCached ?? false;
  const identity = cameraId + ':' + (segment?.id ?? '');
  const cacheKey = segment ? clipCacheKey(cameraId, segment) : '';
  const [source, setSource] = useState({ identity: '', url: '' });
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [retryState, setRetryState] = useState<{ key: string; count: number }>({
    key: '',
    count: 0,
  });
  const activeRevision = retryState.key === cacheKey ? retryState.count : 0;
  const startAt = segment?.startAt;
  const endAt = segment?.endAt;

  useEffect(() => {
    const controller = new AbortController();
    let objectUrl = '';
    setError('');

    if (!segment) {
      setSource({ identity, url: '' });
      setLoading(false);
      return () => controller.abort();
    }

    if (keepCached && activeRevision === 0) {
      const cachedUrl = readCachedClipUrl(cacheKey);
      if (cachedUrl) {
        setSource({ identity, url: cachedUrl });
        setLoading(false);
        return () => controller.abort();
      }
    } else if (keepCached && activeRevision > 0) {
      evictCachedClip(cacheKey);
    }

    setSource({ identity, url: '' });
    setLoading(true);
    getRecordingClip(cameraId, segment, controller.signal)
      .then((blob) => {
        if (controller.signal.aborted) return;
        objectUrl = URL.createObjectURL(blob);
        if (keepCached) storeCachedClipUrl(cacheKey, objectUrl);
        setSource({ identity, url: objectUrl });
      })
      .catch((reason) => {
        if (!controller.signal.aborted) setError(message(reason));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });

    return () => {
      controller.abort();
      if (!keepCached && objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [cameraId, startAt, endAt, identity, activeRevision, keepCached, cacheKey]);

  const warmUrl = keepCached && cacheKey && activeRevision === 0 ? peekCachedClipUrl(cacheKey) : '';
  return {
    url: source.identity === identity ? source.url : warmUrl,
    error,
    loading,
    retry: () =>
      setRetryState((prev) => ({
        key: cacheKey,
        count: (prev.key === cacheKey ? prev.count : 0) + 1,
      })),
  };
}
