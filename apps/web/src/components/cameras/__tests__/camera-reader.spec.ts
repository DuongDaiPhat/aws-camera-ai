// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  cameraReadEndpoint,
  subscribeCameraRead,
  refreshCameraReadUrl,
  stopCameraReaders,
  stopAllCameraReaders,
  type LiveStreamSnapshot,
} from '../live/camera-reader';

class Peer extends EventTarget {
  static instances: Peer[] = [];
  iceGatheringState = 'complete';
  connectionState = 'new';
  localDescription = { type: 'offer', sdp: 'video-offer' };
  ontrack: ((event: RTCTrackEvent) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  close = vi.fn();
  addTransceiver = vi.fn();
  createOffer = vi.fn(async () => this.localDescription);
  setLocalDescription = vi.fn(async () => {});
  setRemoteDescription = vi.fn(async () => {});
  constructor() {
    super();
    Peer.instances.push(this);
  }
}
const address = 'http://localhost:8889/cam_test/?token=private';
const accepted = (location = '/cam_test/whep/session') =>
  new Response('video-answer', {
    status: 201,
    headers: { Location: location },
  });
let fetcher: ReturnType<typeof vi.fn>;
let dispose: (() => void)[];
beforeEach(() => {
  vi.useFakeTimers();
  Peer.instances = [];
  dispose = [];
  vi.stubGlobal('RTCPeerConnection', Peer);
  fetcher = vi.fn(async () => accepted());
  vi.stubGlobal('fetch', fetcher);
});
afterEach(() => {
  dispose.forEach((stop) => stop());
  stopAllCameraReaders();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
async function flush() {
  for (let i = 0; i < 12; i++) await Promise.resolve();
}

it('reports unsupported playback without requesting a session when WebRTC is unavailable', () => {
  vi.stubGlobal('RTCPeerConnection', undefined);
  const listener = vi.fn();
  dispose.push(subscribeCameraRead(address, listener));
  expect(listener).toHaveBeenLastCalledWith({ status: 'unsupported', stream: null });
  expect(fetcher).not.toHaveBeenCalled();
});

it('addresses WHEP with its original token and removes iframe-only options', () => {
  const url = cameraReadEndpoint(address + '&controls=false#player');
  expect(url.pathname).toBe('/cam_test/whep');
  expect(url.searchParams.get('token')).toBe('private');
  expect(url.searchParams.has('controls')).toBe(false);
  expect(url.hash).toBe('');
});

it('reuses the live receiver during the idle window and releases it after 25 seconds idle', async () => {
  const first = vi.fn(),
    second = vi.fn();
  const stop = subscribeCameraRead(address, first);
  dispose.push(subscribeCameraRead(address, second));
  await flush();
  expect(Peer.instances).toHaveLength(1);
  expect(fetcher).toHaveBeenCalledWith(
    expect.stringContaining('/cam_test/whep?token=private'),
    expect.objectContaining({
      method: 'POST',
      headers: expect.objectContaining({ Authorization: 'Bearer private' }),
    }),
  );
  const stream = {} as MediaStream;
  Peer.instances[0]!.ontrack?.({ streams: [stream] } as unknown as RTCTrackEvent);
  expect(second).toHaveBeenLastCalledWith({ status: 'live', stream });
  stop();
  expect(Peer.instances[0]!.close).not.toHaveBeenCalled();
  dispose.pop()!();
  await vi.advanceTimersByTimeAsync(10_000);
  const resumed = vi.fn();
  const stopResumed = subscribeCameraRead(address, resumed);
  expect(resumed).toHaveBeenLastCalledWith({ status: 'live', stream });
  expect(Peer.instances).toHaveLength(1);
  expect(fetcher).toHaveBeenCalledTimes(1);
  stopResumed();
  await vi.advanceTimersByTimeAsync(25_000);
  expect(Peer.instances[0]!.close).toHaveBeenCalledOnce();
  expect(fetcher).toHaveBeenLastCalledWith(
    'http://localhost:8889/cam_test/whep/session',
    expect.objectContaining({ method: 'DELETE' }),
  );
});

it('posts the offer after a direct candidate settles without waiting for ICE completion', async () => {
  dispose.push(subscribeCameraRead(address, vi.fn()));
  const peer = Peer.instances[0]!;
  peer.iceGatheringState = 'gathering';
  peer.localDescription.sdp += '\r\na=candidate:1 1 UDP 1 192.0.2.1 1234 typ host\r\n';
  await flush();
  await vi.advanceTimersByTimeAsync(349);
  expect(fetcher).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(fetcher).toHaveBeenCalledOnce();
});

it('releases a parked reader immediately once its last visual consumer leaves', async () => {
  const stopParked = subscribeCameraRead(address, vi.fn());
  const stopAlsoParked = subscribeCameraRead(address, vi.fn());
  await flush();
  const peer = Peer.instances[0]!;
  peer.ontrack?.({ streams: [{} as MediaStream] } as unknown as RTCTrackEvent);

  stopParked(true);
  expect(peer.close).not.toHaveBeenCalled();
  stopAlsoParked(true);
  expect(peer.close).toHaveBeenCalledOnce();
  expect(fetcher).toHaveBeenLastCalledWith(
    'http://localhost:8889/cam_test/whep/session',
    expect.objectContaining({ method: 'DELETE' }),
  );
});

it('bounds the wait when gathering does not finish and no candidate is available', async () => {
  dispose.push(subscribeCameraRead(address, vi.fn()));
  const peer = Peer.instances[0]!;
  peer.iceGatheringState = 'gathering';
  await flush();
  await vi.advanceTimersByTimeAsync(1499);
  expect(peer.close).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(peer.close).toHaveBeenCalledOnce();
  expect(fetcher).not.toHaveBeenCalled();
});

it('turns a missing stream into unavailable and retries with a refreshed read token', async () => {
  fetcher.mockResolvedValueOnce(new Response('{"error":"stream not found"}', { status: 404 }));
  const listener = vi.fn<(state: LiveStreamSnapshot) => void>();
  dispose.push(subscribeCameraRead(address, listener));
  await flush();
  expect(listener).toHaveBeenLastCalledWith({ status: 'unavailable', stream: null });
  refreshCameraReadUrl(address.replace('private', 'renewed'));
  await vi.advanceTimersByTimeAsync(2500);
  expect(Peer.instances).toHaveLength(2);
  expect(fetcher).toHaveBeenLastCalledWith(
    expect.stringContaining('token=renewed'),
    expect.anything(),
  );
  Peer.instances[1]!.ontrack?.({ streams: [{} as MediaStream] } as unknown as RTCTrackEvent);
  expect(listener.mock.lastCall?.[0].status).toBe('live');
  refreshCameraReadUrl(address.replace('private', 'next-token'));
  expect(Peer.instances).toHaveLength(2);
});

it('closes read sessions on logout and preserves a replacement after stale cleanup', async () => {
  const stop = subscribeCameraRead(address, vi.fn());
  await flush();
  stopAllCameraReaders();
  expect(Peer.instances[0]!.close).toHaveBeenCalledOnce();
  expect(fetcher).toHaveBeenLastCalledWith(
    'http://localhost:8889/cam_test/whep/session',
    expect.objectContaining({ method: 'DELETE' }),
  );

  dispose.push(subscribeCameraRead(address.replace('private', 'new-session'), vi.fn()));
  await flush();
  stop();
  dispose.push(subscribeCameraRead(address, vi.fn()));
  expect(Peer.instances).toHaveLength(2);
  expect(Peer.instances[1]!.close).not.toHaveBeenCalled();
});

it('closes only the disabled camera, even during its idle window', async () => {
  const stop = subscribeCameraRead(address, vi.fn(), 'disabled-id');
  dispose.push(subscribeCameraRead(address.replace('cam_test', 'cam_other'), vi.fn(), 'other-id'));
  await flush();
  Peer.instances[0]!.ontrack?.({ streams: [{} as MediaStream] } as unknown as RTCTrackEvent);
  stop();
  stopCameraReaders('disabled-id');
  expect(Peer.instances[0]!.close).toHaveBeenCalledOnce();
  expect(Peer.instances[1]!.close).not.toHaveBeenCalled();
});

it('reconnects after transport failure and releases a reader that never gets a track', async () => {
  const listener = vi.fn();
  dispose.push(subscribeCameraRead(address, listener));
  await flush();
  Peer.instances[0]!.connectionState = 'failed';
  Peer.instances[0]!.onconnectionstatechange?.();
  expect(listener.mock.lastCall?.[0].status).toBe('unavailable');
  await vi.advanceTimersByTimeAsync(2500);
  await vi.advanceTimersByTimeAsync(10000);
  expect(Peer.instances[1]!.close).toHaveBeenCalledOnce();
  expect(listener.mock.lastCall?.[0].status).toBe('unavailable');
});

it('cleans up a late session without closing a newly subscribed receiver or leaking its token', async () => {
  let resolveOld!: (response: Response) => void;
  fetcher.mockImplementationOnce(
    () =>
      new Promise<Response>((resolve) => {
        resolveOld = resolve;
      }),
  );
  const stop = subscribeCameraRead(address, vi.fn());
  await flush();
  stop();
  dispose.push(subscribeCameraRead(address, vi.fn()));
  await flush();
  resolveOld(accepted('/cam_test/whep/old-session'));
  await flush();
  expect(Peer.instances[1]!.close).not.toHaveBeenCalled();
  expect(fetcher).toHaveBeenLastCalledWith(
    'http://localhost:8889/cam_test/whep/old-session',
    expect.objectContaining({ method: 'DELETE' }),
  );
});

it('does not forward session authorization to a cross-origin cleanup URL', async () => {
  fetcher.mockResolvedValueOnce(accepted('https://other.example/session'));
  const stop = subscribeCameraRead(address, vi.fn());
  await flush();
  stop();
  expect(fetcher).toHaveBeenCalledTimes(1);
});
