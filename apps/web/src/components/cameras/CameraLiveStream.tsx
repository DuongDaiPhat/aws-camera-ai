'use client';

import React, { useEffect, useRef, useState, type SyntheticEvent } from 'react';
import { CameraOff } from 'lucide-react';
import {
  cameraReadKey,
  subscribeCameraRead,
  refreshCameraReadUrl,
  retryCameraRead,
  type LiveStreamSnapshot,
  type LiveStreamStatus,
} from './live/camera-reader';
import styles from './styles/camera-live-stream.module.css';

const VIDEO_WAIT_TIMEOUT_MS = 10000;
const VIDEO_PROGRESS_POLL_MS = 1000;
const VIDEO_STALL_GRACE_MS = 1500;
const EMPTY: LiveStreamSnapshot = { status: 'connecting', stream: null };

interface CameraLiveStreamProps {
  cameraId?: string;
  streamUrl: string;
  title: string;
  className?: string;
  interactive?: boolean;
  suspended?: boolean;
  poster?: string;
  onStatusChange?: (status: LiveStreamStatus) => void;
  onAspectChange?: (aspect: number) => void;
}

export function CameraLiveStream({
  cameraId,
  streamUrl,
  title,
  className,
  interactive = true,
  suspended = false,
  poster,
  onStatusChange,
  onAspectChange,
}: CameraLiveStreamProps) {
  const video = useRef<HTMLVideoElement>(null);
  const notify = useRef(onStatusChange);
  notify.current = onStatusChange;
  const key = cameraReadKey(streamUrl);
  const address = useRef(streamUrl);
  address.current = streamUrl;
  const parked = useRef(suspended);
  parked.current = suspended;
  const [read, setRead] = useState({ key: '', snapshot: EMPTY });
  const [playingStream, setPlayingStream] = useState<MediaStream | null>(null);
  const currentPlayingStream = useRef(playingStream);
  currentPlayingStream.current = playingStream;
  const [blockedStream, setBlockedStream] = useState<MediaStream | null>(null);
  const startedStream = useRef<MediaStream | null>(null);
  const stallTimer = useRef<ReturnType<typeof setTimeout>>();
  const snapshot = read.key === key ? read.snapshot : EMPTY;
  const needsManualPlay =
    !suspended && snapshot.stream !== null && blockedStream === snapshot.stream;
  const showPoster = Boolean(poster) && (!snapshot.stream || playingStream !== snapshot.stream);
  const status =
    snapshot.status === 'live' && (needsManualPlay || playingStream !== snapshot.stream)
      ? 'connecting'
      : snapshot.status;
  const waitingForFirstFrame =
    snapshot.status === 'live' &&
    Boolean(snapshot.stream) &&
    startedStream.current !== snapshot.stream;

  useEffect(() => {
    const unsubscribe = subscribeCameraRead(
      address.current,
      (snapshot) => setRead({ key, snapshot }),
      cameraId,
    );
    return () => unsubscribe(parked.current);
  }, [cameraId, key]);
  useEffect(() => refreshCameraReadUrl(streamUrl), [streamUrl]);
  useEffect(() => {
    const node = video.current;
    if (!node) return;
    node.srcObject = snapshot.stream;
    return () => {
      node.srcObject = null;
    };
  }, [snapshot.stream]);
  useEffect(() => {
    const node = video.current;
    const stream = snapshot.stream;
    if (!node || !stream) return;
    let active = true;
    if (suspended) node.pause();
    else {
      void node.play()?.catch((error: DOMException) => {
        if (active && error?.name === 'NotAllowedError') setBlockedStream(stream);
      });
    }
    return () => {
      active = false;
      clearTimeout(stallTimer.current);
      stallTimer.current = undefined;
    };
  }, [snapshot.stream, suspended]);
  useEffect(() => {
    notify.current?.(status);
  }, [status]);
  useEffect(() => {
    if (suspended || needsManualPlay || status !== 'connecting' || !snapshot.stream) return;
    const timeout = setTimeout(() => retryCameraRead(streamUrl), VIDEO_WAIT_TIMEOUT_MS);
    return () => clearTimeout(timeout);
  }, [status, snapshot.stream, streamUrl, suspended, needsManualPlay]);
  useEffect(() => {
    if (suspended || needsManualPlay || !snapshot.stream) return;
    const node = video.current;
    let lastTime = video.current?.currentTime ?? 0;
    let lastProgressAt = Date.now();
    let frame: number | undefined;
    const hasFrameCallback = Boolean(node?.requestVideoFrameCallback);
    const decoded = () => {
      lastProgressAt = Date.now();
      clearTimeout(stallTimer.current);
      stallTimer.current = undefined;
      if (currentPlayingStream.current !== snapshot.stream) {
        startedStream.current = snapshot.stream;
        setPlayingStream(snapshot.stream);
      }
      frame = node?.requestVideoFrameCallback(decoded);
    };
    if (hasFrameCallback) frame = node!.requestVideoFrameCallback(decoded);
    const interval = setInterval(() => {
      // Background tabs may suspend frame callbacks without losing the transport.
      if (document.hidden) {
        lastProgressAt = Date.now();
        return;
      }
      const currentTime = video.current?.currentTime ?? 0;
      if (!hasFrameCallback && currentTime !== lastTime) {
        lastTime = currentTime;
        lastProgressAt = Date.now();
      }
      if (Date.now() - lastProgressAt >= VIDEO_WAIT_TIMEOUT_MS) retryCameraRead(address.current);
    }, VIDEO_PROGRESS_POLL_MS);
    return () => {
      clearInterval(interval);
      if (frame !== undefined) node?.cancelVideoFrameCallback(frame);
    };
  }, [snapshot.stream, suspended, needsManualPlay]);

  function reportAspect(event: SyntheticEvent<HTMLVideoElement>) {
    const { videoWidth, videoHeight } = event.currentTarget;
    if (videoWidth > 0 && videoHeight > 0) onAspectChange?.(videoWidth / videoHeight);
  }

  function handleStall() {
    if (suspended || !snapshot.stream || stallTimer.current !== undefined) return;
    stallTimer.current = setTimeout(() => {
      stallTimer.current = undefined;
      setPlayingStream(null);
    }, VIDEO_STALL_GRACE_MS);
  }

  return (
    <div className={`${styles.player} ${className ?? ''}`} data-stream-status={status}>
      <video
        ref={video}
        autoPlay={!suspended}
        poster={poster}
        muted
        playsInline
        controls={interactive}
        controlsList="nofullscreen"
        disablePictureInPicture
        aria-label={`Luồng trực tiếp ${title}`}
        onLoadedMetadata={reportAspect}
        onResize={reportAspect}
        onPlaying={() => {
          clearTimeout(stallTimer.current);
          stallTimer.current = undefined;
          setBlockedStream(null);
          startedStream.current = snapshot.stream;
          setPlayingStream(snapshot.stream);
        }}
        onWaiting={handleStall}
        onStalled={handleStall}
        onError={() => {
          clearTimeout(stallTimer.current);
          stallTimer.current = undefined;
          setBlockedStream(null);
          setPlayingStream(null);
          if (!suspended) retryCameraRead(streamUrl);
        }}
      />
      {needsManualPlay ? (
        <div className={styles.state} data-poster={showPoster}>
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              void video.current?.play()?.catch(() => undefined);
            }}
          >
            Chạm để phát
          </button>
        </div>
      ) : (
        status !== 'live' &&
        !waitingForFirstFrame && (
          <div className={styles.state} data-poster={showPoster} role="status">
            <CameraOff aria-hidden="true" />
            <strong>
              {status === 'unsupported'
                ? 'Trình duyệt chưa hỗ trợ xem trực tiếp'
                : status === 'unavailable'
                  ? 'Chưa nhận được tín hiệu camera'
                  : 'Đang kết nối camera…'}
            </strong>
            <span>
              {status === 'unsupported'
                ? 'Hãy sử dụng trình duyệt có hỗ trợ WebRTC.'
                : status === 'unavailable'
                  ? 'Bật nguồn phát hoặc kiểm tra kết nối. Hệ thống sẽ tự thử lại.'
                  : 'Đang chờ hình ảnh từ nguồn phát.'}
            </span>
          </div>
        )
      )}
    </div>
  );
}
