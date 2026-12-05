// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { it, expect, vi } from 'vitest';
import { publishWebcam } from '../source/webcam-publish';
import {
  getWebcamSession,
  startWebcamPreview,
  startWebcamPublish,
  stopAllWebcamSessions,
  stopWebcamSession,
  useWebcamSession,
} from '../source/webcam-session-manager';
import { revokeBrowserPublishSession } from '@/lib/cameras-client';
vi.mock('../source/webcam-publish', () => ({ publishWebcam: vi.fn() }));
vi.mock('@/lib/cameras-client', () => ({ revokeBrowserPublishSession: vi.fn(async () => {}) }));
function Consumer() {
  const session = useWebcamSession('owner');
  return <span>{session.isPublishing ? 'publishing' : 'stopped'}</span>;
}
it('keeps one publisher across view unmounts, repeat starts and module refresh; only explicit stop closes capture', async () => {
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
    value: true,
    configurable: true,
  });
  const track = { stop: vi.fn() },
    stream = { active: true, getTracks: () => [track] } as unknown as MediaStream;
  const pc = {
    connectionState: 'connected',
    close: vi.fn(),
    addEventListener: vi.fn(),
  } as unknown as RTCPeerConnection;
  vi.mocked(publishWebcam).mockResolvedValue(pc);
  Object.defineProperty(navigator, 'mediaDevices', {
    value: { getUserMedia: vi.fn(async () => stream) },
    configurable: true,
  });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<Consumer />));
    await act(async () => startWebcamPublish('owner'));
    await act(async () => root.render(<span>Dashboard</span>));
    await startWebcamPublish('owner');
    expect(publishWebcam).toHaveBeenCalledTimes(1);
    expect(track.stop).not.toHaveBeenCalled();
    expect(pc.close).not.toHaveBeenCalled();
    await act(async () => root.render(<Consumer />));
    expect(host.textContent).toBe('publishing');
    vi.resetModules();
    const refreshed = await import('../source/webcam-session-manager');
    expect(refreshed.getWebcamSession('owner').pc).toBe(pc);
    await refreshed.startWebcamPublish('owner');
    expect(publishWebcam).toHaveBeenCalledTimes(1);
    getWebcamSession('viewer-only');
    await act(async () => root.render(null));
    stopAllWebcamSessions();
    expect(pc.close).toHaveBeenCalledOnce();
    expect(track.stop).toHaveBeenCalledOnce();
    expect(revokeBrowserPublishSession).toHaveBeenCalledWith('owner');
    expect(revokeBrowserPublishSession).not.toHaveBeenCalledWith('viewer-only');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    stopAllWebcamSessions();
    vi.restoreAllMocks();
  }
});

it('discards a delayed camera permission response after stop', async () => {
  const track = { stop: vi.fn() };
  const stream = { active: true, getTracks: () => [track] };
  let resolveCapture!: (value: typeof stream) => void;
  const getUserMedia = vi.fn(
    () =>
      new Promise<typeof stream>((resolve) => {
        resolveCapture = resolve;
      }),
  );
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } });
  const camera = 'cancel-preview';
  try {
    const preview = startWebcamPreview(camera, 'external');
    expect(getUserMedia).toHaveBeenCalledWith({
      video: expect.objectContaining({ deviceId: { exact: 'external' } }),
    });
    await stopWebcamSession(camera);
    resolveCapture(stream);
    await expect(preview).rejects.toHaveProperty('name', 'AbortError');
    expect(track.stop).toHaveBeenCalledOnce();
    expect(getWebcamSession(camera)).toMatchObject({
      stream: null,
      error: null,
      isPreviewing: false,
    });
  } finally {
    stopAllWebcamSessions();
  }
});

it('closes a late publisher and aborts its request when capture is stopped', async () => {
  const track = { stop: vi.fn() };
  const stream = { active: true, getTracks: () => [track] };
  const peer = { close: vi.fn() } as unknown as RTCPeerConnection;
  let resolvePublish!: (value: RTCPeerConnection) => void;
  const publisher = vi.mocked(publishWebcam);
  publisher.mockClear();
  publisher.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolvePublish = resolve;
      }),
  );
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia: vi.fn(async () => stream) },
  });
  const camera = 'cancel-publish';
  try {
    const publishing = startWebcamPublish(camera);
    await vi.waitFor(() => expect(publisher).toHaveBeenCalledOnce());
    const options = publisher.mock.calls[0][2];
    await stopWebcamSession(camera);
    expect(options?.signal?.aborted).toBe(true);
    resolvePublish(peer);
    await publishing;
    expect(peer.close).toHaveBeenCalledOnce();
    expect(track.stop).toHaveBeenCalledOnce();
    expect(getWebcamSession(camera)).toMatchObject({ pc: null, isPublishing: false });
  } finally {
    stopAllWebcamSessions();
    vi.clearAllMocks();
  }
});

it('reuses capture after sustained disconnection and releases the webcam at the retry limit', async () => {
  vi.useFakeTimers();
  const track = { readyState: 'live', stop: vi.fn() };
  const stream = { active: true, getTracks: () => [track], getVideoTracks: () => [track] };
  const peers = Array.from({ length: 4 }, () =>
    Object.assign(new EventTarget(), { connectionState: 'connected', close: vi.fn() }),
  );
  const getUserMedia = vi.fn(async () => stream);
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } });
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.mocked(publishWebcam).mockClear();
  for (const peer of peers)
    vi.mocked(publishWebcam).mockResolvedValueOnce(peer as unknown as RTCPeerConnection);
  const camera = 'retry-limit';
  try {
    await startWebcamPublish(camera);
    const first = peers[0];
    first.connectionState = 'disconnected';
    first.dispatchEvent(new Event('connectionstatechange'));
    await vi.advanceTimersByTimeAsync(2999);
    expect(publishWebcam).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(getWebcamSession(camera).pc).toBe(peers[1]);
    for (const peer of peers.slice(1)) {
      peer.connectionState = 'failed';
      peer.dispatchEvent(new Event('connectionstatechange'));
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(publishWebcam).toHaveBeenCalledTimes(4);
    expect(getUserMedia).toHaveBeenCalledOnce();
    expect(track.stop).toHaveBeenCalledOnce();
    expect(getWebcamSession(camera)).toMatchObject({
      pc: null,
      isPublishing: false,
      error: 'Không thể nối lại webcam. Hãy thử truyền phát lại.',
    });
  } finally {
    stopAllWebcamSessions();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  }
});

it('waits for the network to return before recreating a disconnected WHIP publisher', async () => {
  vi.useFakeTimers();
  const camera = 'offline-during-recovery';
  const track = { readyState: 'live', stop: vi.fn() };
  const stream = { active: true, getTracks: () => [track], getVideoTracks: () => [track] };
  const getUserMedia = vi.fn(async () => stream);
  const originalPeer = Object.assign(new EventTarget(), {
    connectionState: 'connected',
    close: vi.fn(),
  });
  const recoveredPeer = Object.assign(new EventTarget(), {
    connectionState: 'connected',
    close: vi.fn(),
  });
  const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } });
  const publisher = vi.mocked(publishWebcam);
  publisher.mockClear();
  publisher
    .mockResolvedValueOnce(originalPeer as unknown as RTCPeerConnection)
    .mockImplementationOnce(async () => {
      if (!navigator.onLine) throw new TypeError('Failed to fetch');
      return recoveredPeer as unknown as RTCPeerConnection;
    });

  try {
    await startWebcamPublish(camera);
    originalPeer.connectionState = 'disconnected';
    originalPeer.dispatchEvent(new Event('connectionstatechange'));
    online.mockReturnValue(false);
    window.dispatchEvent(new Event('offline'));
    await vi.advanceTimersByTimeAsync(3000);
    expect(publisher).toHaveBeenCalledOnce();
    expect(originalPeer.close).not.toHaveBeenCalled();
    expect(track.stop).not.toHaveBeenCalled();

    online.mockReturnValue(true);
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(3000);
    expect(publisher).toHaveBeenCalledTimes(2);
    expect(originalPeer.close).toHaveBeenCalledOnce();
    expect(getUserMedia).toHaveBeenCalledOnce();
    expect(getWebcamSession(camera)).toMatchObject({ pc: recoveredPeer, isPublishing: true });
  } finally {
    stopAllWebcamSessions();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  }
});

it.each(['resume', 'cancel'])(
  'can %s a failed WHIP reconnect after the network goes offline',
  async (action) => {
    vi.useFakeTimers();
    const camera = 'temporary-reconnect-error';
    const track = { readyState: 'live', stop: vi.fn() };
    const stream = { active: true, getTracks: () => [track], getVideoTracks: () => [track] };
    const getUserMedia = vi.fn(async () => stream);
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia },
    });
    const peer = () =>
      Object.assign(new EventTarget(), { connectionState: 'connected', close: vi.fn() });
    const original = peer();
    const recovered = peer();
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
    const publisher = vi.mocked(publishWebcam);
    publisher.mockClear();
    publisher
      .mockResolvedValueOnce(original as unknown as RTCPeerConnection)
      .mockRejectedValueOnce(new TypeError('Failed to fetch'));
    if (action === 'resume')
      publisher.mockResolvedValueOnce(recovered as unknown as RTCPeerConnection);
    try {
      await startWebcamPublish(camera);
      original.connectionState = 'failed';
      original.dispatchEvent(new Event('connectionstatechange'));
      await vi.advanceTimersByTimeAsync(0);
      expect(track.stop).not.toHaveBeenCalled();
      online.mockReturnValue(false);
      await vi.advanceTimersByTimeAsync(1000);
      expect(publisher).toHaveBeenCalledTimes(2);
      if (action === 'cancel') await stopWebcamSession(camera);
      online.mockReturnValue(true);
      window.dispatchEvent(new Event('online'));
      await vi.advanceTimersByTimeAsync(0);
      expect(getUserMedia).toHaveBeenCalledOnce();
      if (action === 'resume') {
        expect(getWebcamSession(camera).pc).toBe(recovered);
        expect(publisher).toHaveBeenCalledTimes(3);
        expect(track.stop).not.toHaveBeenCalled();
      } else {
        expect(getWebcamSession(camera).stream).toBeNull();
        expect(publisher).toHaveBeenCalledTimes(2);
        expect(track.stop).toHaveBeenCalledOnce();
      }
    } finally {
      stopAllWebcamSessions();
      vi.useRealTimers();
      vi.restoreAllMocks();
      vi.clearAllMocks();
    }
  },
);

it('normalizes portrait video for Frigate and releases the derived track on stop', async () => {
  const originalTrack = { getSettings: () => ({ width: 720, height: 1280 }), stop: vi.fn() };
  const original = {
    active: true,
    getTracks: () => [originalTrack],
    getVideoTracks: () => [originalTrack],
  };
  const outputTrack = { stop: vi.fn() };
  const normalized = { getTracks: () => [outputTrack] };
  const camera = 'portrait';
  const peer = new EventTarget() as RTCPeerConnection;
  peer.close = vi.fn();
  vi.mocked(publishWebcam).mockResolvedValue(peer);
  Object.defineProperty(navigator, 'mediaDevices', {
    value: { getUserMedia: vi.fn(async () => original) },
    configurable: true,
  });
  const drawImage = vi.fn();
  const fillRect = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    drawImage,
    fillRect,
  } as unknown as CanvasRenderingContext2D);
  const captureStream = vi.fn(() => normalized);
  Object.defineProperty(HTMLCanvasElement.prototype, 'captureStream', {
    configurable: true,
    value: captureStream,
  });
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  try {
    await startWebcamPublish(camera);
    expect(captureStream).toHaveBeenCalledWith(20);
    expect(publishWebcam).toHaveBeenLastCalledWith(
      camera,
      normalized,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(drawImage).toHaveBeenCalledWith(expect.any(HTMLVideoElement), 437.5, 0, 405, 720);
    expect(getWebcamSession(camera).stream).toBe(original);
    await stopWebcamSession(camera);
    expect(outputTrack.stop).toHaveBeenCalledOnce();
    expect(originalTrack.stop).toHaveBeenCalledOnce();
  } finally {
    Reflect.deleteProperty(HTMLCanvasElement.prototype, 'captureStream');
    stopAllWebcamSessions();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  }
});

it('switches the published track from landscape to portrait and back in the same WHIP session', async () => {
  const rawTrack = {
    kind: 'video',
    getSettings: () => ({ width: 1280, height: 720 }),
    stop: vi.fn(),
  };
  const stream = { active: true, getTracks: () => [rawTrack], getVideoTracks: () => [rawTrack] };
  const derivedTrack = { kind: 'video', stop: vi.fn() };
  const normalized = { getTracks: () => [derivedTrack], getVideoTracks: () => [derivedTrack] };
  const replaceTrack = vi.fn(async () => {});
  const peer = Object.assign(new EventTarget(), {
    close: vi.fn(),
    getSenders: () => [{ track: rawTrack, replaceTrack }],
  });
  vi.mocked(publishWebcam).mockResolvedValue(peer as unknown as RTCPeerConnection);
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia: vi.fn(async () => stream) },
  });
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  const drawImage = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    drawImage,
    fillRect: vi.fn(),
  } as unknown as CanvasRenderingContext2D);
  const captureStream = vi.fn(() => normalized);
  Object.defineProperty(HTMLCanvasElement.prototype, 'captureStream', {
    configurable: true,
    value: captureStream,
  });
  const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  try {
    await startWebcamPublish('rotate');
    expect(publishWebcam).toHaveBeenLastCalledWith('rotate', stream, expect.anything());
    expect(captureStream).not.toHaveBeenCalled();
    const sourceVideo = play.mock.contexts[0] as HTMLVideoElement;
    Object.defineProperties(sourceVideo, {
      videoWidth: { value: 720, configurable: true },
      videoHeight: { value: 1280, configurable: true },
    });
    sourceVideo.dispatchEvent(new Event('resize'));
    await vi.waitFor(() => expect(replaceTrack).toHaveBeenCalledWith(derivedTrack));
    expect(drawImage).toHaveBeenCalledWith(sourceVideo, 437.5, 0, 405, 720);
    Object.defineProperties(sourceVideo, {
      videoWidth: { value: 1280 },
      videoHeight: { value: 720 },
    });
    sourceVideo.dispatchEvent(new Event('resize'));
    await vi.waitFor(() => expect(replaceTrack).toHaveBeenLastCalledWith(rawTrack));
    expect(derivedTrack.stop).toHaveBeenCalledOnce();
    expect(publishWebcam).toHaveBeenCalledTimes(1);
    expect(rawTrack.stop).not.toHaveBeenCalled();
  } finally {
    stopAllWebcamSessions();
    Reflect.deleteProperty(HTMLCanvasElement.prototype, 'captureStream');
    vi.restoreAllMocks();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  }
});

it('resumes an ended mobile capture on foreground and releases its wake lock when stopped', async () => {
  const camera = 'mobile-recovery';
  const firstTrack = Object.assign(new EventTarget(), { readyState: 'live', stop: vi.fn() });
  const nextTrack = Object.assign(new EventTarget(), { readyState: 'live', stop: vi.fn() });
  const first = { active: true, getTracks: () => [firstTrack], getVideoTracks: () => [firstTrack] };
  const next = { active: true, getTracks: () => [nextTrack], getVideoTracks: () => [nextTrack] };
  const firstPeer = Object.assign(new EventTarget(), {
    connectionState: 'connected',
    close: vi.fn(),
  });
  const nextPeer = Object.assign(new EventTarget(), {
    connectionState: 'connected',
    close: vi.fn(),
  });
  vi.mocked(publishWebcam)
    .mockResolvedValueOnce(firstPeer as unknown as RTCPeerConnection)
    .mockResolvedValueOnce(nextPeer as unknown as RTCPeerConnection);
  const getUserMedia = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(next);
  const release = vi.fn(async () => {});
  const request = vi.fn(async () => ({ release, released: false }));
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } });
  Object.defineProperty(navigator, 'wakeLock', { configurable: true, value: { request } });
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  try {
    await startWebcamPublish(camera);
    expect(request).toHaveBeenCalledWith('screen');
    visibility.mockReturnValue('hidden');
    firstTrack.readyState = 'ended';
    firstTrack.dispatchEvent(new Event('ended'));
    expect(getUserMedia).toHaveBeenCalledOnce();
    visibility.mockReturnValue('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.waitFor(() => expect(getWebcamSession(camera).pc).toBe(nextPeer));
    expect(firstPeer.close).toHaveBeenCalledOnce();
    expect(getUserMedia).toHaveBeenCalledTimes(2);
    await stopWebcamSession(camera);
    expect(release).toHaveBeenCalledTimes(2);
    expect(nextPeer.close).toHaveBeenCalledOnce();
  } finally {
    Reflect.deleteProperty(navigator, 'wakeLock');
    stopAllWebcamSessions();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  }
});
