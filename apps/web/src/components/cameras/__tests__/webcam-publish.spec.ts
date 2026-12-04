import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import {
  createBrowserPublishSession,
  fetchCamera,
  updateCameraSource,
  updateCameraState,
} from '@/lib/cameras-client';
import { publishWebcam } from '../source/webcam-publish';

vi.mock('@/lib/cameras-client', () => ({
  createBrowserPublishSession: vi.fn(),
  fetchCamera: vi.fn(),
  updateCameraSource: vi.fn(),
  updateCameraState: vi.fn(),
}));

const cameraStream = {
  getTracks: () => [{ kind: 'video', readyState: 'live' }],
} as unknown as MediaStream;

describe('publishWebcam', () => {
  beforeEach(() => {
    vi.mocked(fetchCamera).mockResolvedValue({ sourceType: 'RTSP', isEnabled: false } as Awaited<
      ReturnType<typeof fetchCamera>
    >);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it.each([
    ['host', '[]', 400],
    ['host', '{malformed', 400],
    ['host', '[null,{"urls":[]},{"urls":"https://invalid.example.test"}]', 400],
    ['srflx', '[{"urls":"stun:stun.example.test:3478"}]', 400],
    ['host', '[{"urls":"stun:stun.example.test:3478"}]', 1500],
  ])(
    'sends an offer after a %s candidate and prefers compatible H.264',
    async (candidate, servers, settleMs) => {
      vi.useFakeTimers();
      vi.stubEnv('NEXT_PUBLIC_WEBRTC_ICE_SERVERS', servers);
      vi.mocked(createBrowserPublishSession).mockResolvedValue({
        publishUrl: 'https://media.example.test/cam/whip',
        streamKey: 'cam',
        token: 'test-token',
        expiresAt: new Date().toISOString(),
      });
      const vp8 = { mimeType: 'video/VP8' };
      const high = { mimeType: 'video/H264', sdpFmtpLine: 'profile-level-id=64001f' };
      const baseline = {
        mimeType: 'video/H264',
        sdpFmtpLine: 'packetization-mode=1;profile-level-id=42e01f',
      };
      const track = { kind: 'video', readyState: 'live' };
      const setCodecPreferences = vi.fn();
      const addTransceiver = vi.fn();
      const sendOffer = vi.fn(async () => ({ ok: true, text: async () => 'answer' }));
      const offer = `v=0\r\na=candidate:1 1 udp 1 192.0.2.1 32000 typ ${candidate}\r\n`;
      class Peer extends EventTarget {
        iceGatheringState = 'gathering';
        localDescription = { sdp: offer };
        addTrack = vi.fn();
        addTransceiver = addTransceiver;
        getTransceivers = () => [{ sender: { track }, setCodecPreferences }];
        getSenders = () => [];
        close = vi.fn();
        createOffer = vi.fn(async () => ({ type: 'offer', sdp: offer }));
        setLocalDescription = vi.fn(async () => {});
        setRemoteDescription = vi.fn(async () => {});
      }
      vi.stubGlobal('RTCPeerConnection', Peer);
      vi.stubGlobal('RTCRtpSender', { getCapabilities: () => ({ codecs: [vp8, high, baseline] }) });
      vi.stubGlobal('fetch', sendOffer);
      const stream = { getTracks: () => [track] } as unknown as MediaStream;
      const published = publishWebcam('cam', stream);
      await vi.advanceTimersByTimeAsync(settleMs === 1500 ? 1499 : settleMs);
      if (settleMs === 1500) {
        expect(sendOffer).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
      }
      expect(sendOffer).toHaveBeenCalledWith(
        'https://media.example.test/cam/whip',
        expect.objectContaining({ body: offer }),
      );
      await published;
      expect(setCodecPreferences).toHaveBeenCalledWith([baseline, high, vp8]);
      expect(addTransceiver).toHaveBeenCalledWith(track, {
        direction: 'sendonly',
        streams: [stream],
        sendEncodings: [{ maxFramerate: 20, maxBitrate: 1_800_000 }],
      });
    },
  );

  it('configures and enables the webcam before publishing with the camera-bound bearer token', async () => {
    const calls: string[] = [];
    vi.mocked(updateCameraSource).mockImplementation(async () => {
      calls.push('source');
      return {} as Awaited<ReturnType<typeof updateCameraSource>>;
    });
    vi.mocked(updateCameraState).mockImplementation(async () => {
      calls.push('state');
      return { frigateSync: { status: 'SYNCED' } } as Awaited<ReturnType<typeof updateCameraState>>;
    });
    vi.mocked(createBrowserPublishSession).mockImplementation(async () => {
      calls.push('session');
      return {
        publishUrl: 'http://localhost:8889/cam_test/whip',
        streamKey: 'cam_test',
        token: 'short-lived-token',
        expiresAt: new Date(Date.now() + 60000).toISOString(),
      };
    });

    class FakePeerConnection {
      iceGatheringState = 'complete';
      addTrack = vi.fn();
      getSenders = () => [];
      createOffer = vi.fn().mockResolvedValue({ type: 'offer', sdp: 'offer-sdp' });
      setLocalDescription = vi.fn().mockResolvedValue(undefined);
      setRemoteDescription = vi.fn().mockResolvedValue(undefined);
      close = vi.fn();
      localDescription = { sdp: 'offer-sdp' };
    }
    vi.stubGlobal('RTCPeerConnection', FakePeerConnection);
    vi.stubGlobal(
      'RTCSessionDescription',
      class {
        constructor(public description: unknown) {}
      },
    );
    const fetchMock = vi.fn().mockImplementation(async () => {
      calls.push('whip');
      return { ok: true, text: async () => 'answer-sdp' };
    });
    vi.stubGlobal('fetch', fetchMock);

    await publishWebcam('camera-id', cameraStream);

    expect(calls).toEqual(['source', 'state', 'session', 'whip']);
    expect(fetchCamera).toHaveBeenCalledTimes(1);
    expect(updateCameraSource).toHaveBeenCalledWith('camera-id', {
      sourceType: 'BROWSER_WEBCAM',
      videoLoop: true,
      transport: 'TCP',
    });
    expect(fetchMock).toHaveBeenCalledWith(
      'http://localhost:8889/cam_test/whip',
      expect.objectContaining({
        headers: {
          'Content-Type': 'application/sdp',
          Authorization: 'Bearer short-lived-token',
        },
      }),
    );
  });

  it('does not publish when Frigate fails to accept the camera configuration', async () => {
    vi.mocked(updateCameraSource).mockResolvedValue(
      {} as Awaited<ReturnType<typeof updateCameraSource>>,
    );
    vi.mocked(fetchCamera).mockResolvedValue({
      sourceType: 'BROWSER_WEBCAM',
      isEnabled: true,
      frigateSync: { status: 'FAILED' },
    } as Awaited<ReturnType<typeof fetchCamera>>);
    vi.mocked(createBrowserPublishSession).mockRejectedValue(new Error('Frigate unavailable'));
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(publishWebcam('camera-id', cameraStream)).rejects.toThrow('Frigate unavailable');
    expect(createBrowserPublishSession).toHaveBeenCalledWith('camera-id');
    expect(updateCameraSource).not.toHaveBeenCalled();
    expect(updateCameraState).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not replace the source or enable the camera during automatic recovery', async () => {
    await expect(publishWebcam('cam', cameraStream, { reconnect: true })).rejects.toThrow(
      'Cấu hình camera đã thay đổi',
    );
    expect(updateCameraSource).not.toHaveBeenCalled();
    expect(updateCameraState).not.toHaveBeenCalled();
    expect(createBrowserPublishSession).not.toHaveBeenCalled();
  });

  it('rejects a stream without a live video track before changing camera configuration', async () => {
    const noVideo = {
      getTracks: () => [{ kind: 'video', readyState: 'ended' }],
    } as unknown as MediaStream;
    await expect(publishWebcam('cam', noVideo)).rejects.toThrow('Webcam chưa có hình ảnh');
    expect(fetchCamera).not.toHaveBeenCalled();
  });

  it('does not configure or publish when stopped while reading the camera', async () => {
    const controller = new AbortController();
    let returnCamera!: (camera: Awaited<ReturnType<typeof fetchCamera>>) => void;
    vi.mocked(fetchCamera).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          returnCamera = resolve;
        }),
    );
    const publish = publishWebcam('cam', cameraStream, { signal: controller.signal });
    controller.abort();
    returnCamera({ sourceType: 'RTSP', isEnabled: false } as Awaited<
      ReturnType<typeof fetchCamera>
    >);
    await expect(publish).rejects.toMatchObject({ name: 'AbortError' });
    expect(updateCameraSource).not.toHaveBeenCalled();
    expect(updateCameraState).not.toHaveBeenCalled();
    expect(createBrowserPublishSession).not.toHaveBeenCalled();
  });

  it('reuses an enabled webcam configuration without resetting Frigate or recording', async () => {
    vi.mocked(fetchCamera).mockResolvedValue({
      sourceType: 'BROWSER_WEBCAM',
      isEnabled: true,
      frigateSync: { status: 'SYNCED' },
    } as Awaited<ReturnType<typeof fetchCamera>>);
    vi.mocked(createBrowserPublishSession).mockResolvedValue({
      publishUrl: 'http://localhost:8889/cam/whip',
      token: 'test-token',
      streamKey: 'cam',
      expiresAt: new Date().toISOString(),
    });
    class Peer {
      iceGatheringState = 'complete';
      localDescription = { sdp: 'offer' };
      addTrack = vi.fn();
      getSenders = () => [];
      close = vi.fn();
      createOffer = vi.fn(async () => ({ type: 'offer', sdp: 'offer' }));
      setLocalDescription = vi.fn(async () => {});
      setRemoteDescription = vi.fn(async () => {});
    }
    vi.stubGlobal('RTCPeerConnection', Peer);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, text: async () => 'answer' })),
    );
    await publishWebcam('already-live', cameraStream);
    expect(updateCameraSource).not.toHaveBeenCalled();
    expect(updateCameraState).not.toHaveBeenCalled();
    expect(createBrowserPublishSession).toHaveBeenCalledOnce();
  });

  it('requests regular video keyframes only while the webcam publisher is open', async () => {
    vi.useFakeTimers();
    vi.mocked(fetchCamera).mockResolvedValue({
      sourceType: 'BROWSER_WEBCAM',
      isEnabled: true,
    } as Awaited<ReturnType<typeof fetchCamera>>);
    vi.mocked(createBrowserPublishSession).mockResolvedValue({
      publishUrl: 'http://localhost:8889/cam/whip',
      token: 'test-token',
      streamKey: 'cam',
      expiresAt: new Date().toISOString(),
    });
    const video = {
      track: { kind: 'video', readyState: 'live' },
      getParameters: vi.fn(() => ({ encodings: [{}] })),
      setParameters: vi.fn(async () => {}),
    };
    class Peer {
      connectionState = 'connected';
      iceGatheringState = 'complete';
      localDescription = { sdp: 'offer' };
      addTrack = vi.fn();
      getSenders = () => [video];
      createOffer = vi.fn(async () => ({ type: 'offer', sdp: 'offer' }));
      setLocalDescription = vi.fn(async () => {});
      setRemoteDescription = vi.fn(async () => {});
      close() {
        this.connectionState = 'closed';
      }
    }
    vi.stubGlobal('RTCPeerConnection', Peer);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, text: async () => 'answer' })),
    );
    const pc = await publishWebcam('cam', {
      getTracks: () => [video.track],
    } as unknown as MediaStream);
    await vi.advanceTimersByTimeAsync(1500);
    expect(video.setParameters).toHaveBeenCalledTimes(2);
    expect(video.setParameters).toHaveBeenLastCalledWith(
      { encodings: [{}] },
      { encodingOptions: [{ keyFrame: true }] },
    );
    pc.close();
    await vi.advanceTimersByTimeAsync(2000);
    expect(video.setParameters).toHaveBeenCalledTimes(2);
  });

  it.each(['abort', 'timeout', 'complete'] as const)(
    'cleans up ICE listeners when candidate gathering ends through %s',
    async (outcome) => {
      vi.useFakeTimers();
      vi.mocked(fetchCamera).mockResolvedValue({
        sourceType: 'BROWSER_WEBCAM',
        isEnabled: true,
      } as Awaited<ReturnType<typeof fetchCamera>>);
      vi.mocked(createBrowserPublishSession).mockResolvedValue({
        publishUrl: 'https://media.example.test/cam/whip',
        token: 'lease',
        streamKey: 'cam',
        expiresAt: new Date().toISOString(),
      });
      const offer = { type: 'offer', sdp: 'v=0\r\n' };
      const peer = Object.assign(new EventTarget(), {
        iceGatheringState: 'gathering',
        localDescription: offer,
        addTrack: vi.fn(),
        createOffer: vi.fn(async () => offer),
        setLocalDescription: vi.fn(async () => {}),
        close: vi.fn(),
      });
      const removed = vi.spyOn(peer, 'removeEventListener');
      vi.stubGlobal(
        'RTCPeerConnection',
        vi.fn(function () {
          return peer;
        }),
      );
      const sendOffer = vi.fn(async () => ({ ok: false, status: 403 }));
      vi.stubGlobal('fetch', sendOffer);
      const controller = new AbortController();
      const published = publishWebcam('cam', cameraStream, { signal: controller.signal });
      const rejected = expect(published).rejects.toThrow(
        outcome === 'complete'
          ? 'MediaMTX từ chối truyền phát webcam (403)'
          : outcome === 'timeout'
            ? 'Hết thời gian thiết lập kết nối webcam'
            : 'cancel publish',
      );
      await vi.advanceTimersByTimeAsync(0);
      if (outcome === 'abort') controller.abort(new DOMException('cancel publish', 'AbortError'));
      if (outcome === 'timeout') await vi.advanceTimersByTimeAsync(10_000);
      if (outcome === 'complete') {
        peer.iceGatheringState = 'complete';
        peer.dispatchEvent(new Event('icegatheringstatechange'));
      }
      await rejected;
      expect(sendOffer).toHaveBeenCalledTimes(outcome === 'complete' ? 1 : 0);
      expect(peer.close).toHaveBeenCalledOnce();
      expect(removed).toHaveBeenCalledWith('icegatheringstatechange', expect.any(Function));
      expect(removed).toHaveBeenCalledWith('icecandidate', expect.any(Function));
      expect(vi.getTimerCount()).toBe(0);
    },
  );
});
