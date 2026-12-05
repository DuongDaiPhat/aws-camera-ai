import {
  createBrowserPublishSession,
  fetchCamera,
  updateCameraSource,
  updateCameraState,
} from '@/lib/cameras-client';
import { hasWebRtcCandidate, readWebRtcIceServers } from '../live/webrtc-ice-servers';

const ICE_GATHERING_TIMEOUT_MS = 10_000;
const DIRECT_CANDIDATE_SETTLE_MS = 350;
const HOST_CANDIDATE_FALLBACK_MS = 1500;
const KEYFRAME_INTERVAL_MS = 750;
const WEBCAM_VIDEO_ENCODING: RTCRtpEncodingParameters = {
  maxFramerate: 20,
  maxBitrate: 1_800_000,
};

function scheduleWebcamKeyframes(peer: RTCPeerConnection, sender: RTCRtpSender): void {
  const request = async () => {
    if (
      peer.connectionState === 'closed' ||
      peer.connectionState === 'failed' ||
      sender.track?.readyState !== 'live'
    ) {
      return;
    }
    if (peer.connectionState === 'connected') {
      const parameters = sender.getParameters();
      if (parameters.encodings.length > 0) {
        const options = {
          encodingOptions: parameters.encodings.map(() => ({ keyFrame: true })),
        };
        try {
          await sender.setParameters(parameters, options);
        } catch {
          // Keep the negotiated stream if the browser rejects the optional keyframe request.
          return;
        }
      }
    }
    setTimeout(() => void request(), KEYFRAME_INTERVAL_MS);
  };
  setTimeout(() => void request(), KEYFRAME_INTERVAL_MS);
}

function waitForIceGathering(
  pc: RTCPeerConnection,
  waitForServers: boolean,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  if (pc.iceGatheringState === 'complete') return Promise.resolve();

  return new Promise((resolve, reject) => {
    let directTimer: ReturnType<typeof setTimeout> | undefined;
    let allowHost = !waitForServers;
    const cleanup = () => {
      clearTimeout(timeout);
      clearTimeout(hostFallback);
      clearTimeout(directTimer);
      pc.removeEventListener('icegatheringstatechange', checkState);
      pc.removeEventListener('icecandidate', checkState);
      signal?.removeEventListener('abort', abort);
    };
    const complete = () => {
      cleanup();
      resolve();
    };
    const abort = () => {
      cleanup();
      reject(signal?.reason);
    };
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error('Hết thời gian thiết lập kết nối webcam'));
    }, ICE_GATHERING_TIMEOUT_MS);
    const hostFallback = waitForServers
      ? setTimeout(() => {
          allowHost = true;
          if (directTimer === undefined && hasWebRtcCandidate(pc, false)) complete();
        }, HOST_CANDIDATE_FALLBACK_MS)
      : undefined;
    const checkState = () => {
      if (pc.iceGatheringState === 'complete') {
        complete();
      } else if (directTimer === undefined && hasWebRtcCandidate(pc, !allowHost)) {
        directTimer = setTimeout(complete, DIRECT_CANDIDATE_SETTLE_MS);
      }
    };
    pc.addEventListener('icegatheringstatechange', checkState);
    pc.addEventListener('icecandidate', checkState);
    signal?.addEventListener('abort', abort, { once: true });
    checkState();
  });
}

function videoCodecRank(codec: RTCRtpCodec): number {
  if (codec.mimeType.toLowerCase() !== 'video/h264') return 2;
  const parameters = new URLSearchParams((codec.sdpFmtpLine ?? '').replace(/;\s*/g, '&'));
  return parameters.get('profile-level-id')?.toLowerCase() === '42e01f' &&
    parameters.get('packetization-mode') === '1'
    ? 0
    : 1;
}

export async function publishWebcam(
  cameraId: string,
  stream: MediaStream,
  { reconnect = false, signal }: { reconnect?: boolean; signal?: AbortSignal } = {},
): Promise<RTCPeerConnection> {
  const captureTracks = stream.getTracks();
  if (!captureTracks.some((track) => track.kind === 'video' && track.readyState === 'live')) {
    throw new Error('Webcam chưa có hình ảnh. Hãy bật xem trước và thử lại.');
  }
  signal?.throwIfAborted();
  const iceServers = readWebRtcIceServers();
  // Re-entering the source page must not reconfigure Frigate or restart recording.
  const camera = await fetchCamera(cameraId);
  signal?.throwIfAborted();
  if (reconnect && (camera.sourceType !== 'BROWSER_WEBCAM' || !camera.isEnabled)) {
    throw new Error('Cấu hình camera đã thay đổi. Hãy kiểm tra nguồn phát trước khi thử lại.');
  }
  if (camera.sourceType !== 'BROWSER_WEBCAM') {
    await updateCameraSource(cameraId, {
      sourceType: 'BROWSER_WEBCAM',
      videoLoop: true,
      transport: 'TCP',
    });
    signal?.throwIfAborted();
  }
  if (!camera.isEnabled) await updateCameraState(cameraId, true);
  signal?.throwIfAborted();

  const session = await createBrowserPublishSession(cameraId);
  signal?.throwIfAborted();
  const pc = new RTCPeerConnection({ iceServers, bundlePolicy: 'max-bundle' });
  try {
    for (const track of captureTracks) {
      if (track.kind === 'video' && typeof pc.addTransceiver === 'function') {
        pc.addTransceiver(track, {
          direction: 'sendonly',
          streams: [stream],
          sendEncodings: [WEBCAM_VIDEO_ENCODING],
        });
      } else {
        pc.addTrack(track, stream);
      }
    }

    // Ưu tiên codec H.264 để MediaMTX và Frigate xử lý trực tiếp không cần transcode
    if (typeof pc.getTransceivers === 'function') {
      const transceivers = pc.getTransceivers();
      for (const t of transceivers) {
        if (
          t.sender?.track?.kind === 'video' &&
          'setCodecPreferences' in t &&
          typeof RTCRtpSender !== 'undefined' &&
          typeof RTCRtpSender.getCapabilities === 'function'
        ) {
          const capabilities = RTCRtpSender.getCapabilities('video');
          if (capabilities) {
            const codecs = [...capabilities.codecs].sort(
              (a, b) => videoCodecRank(a) - videoCodecRank(b),
            );
            if (codecs[0] && videoCodecRank(codecs[0]) < 2) {
              t.setCodecPreferences(codecs);
            }
          }
        }
      }
    }

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await waitForIceGathering(pc, iceServers.length > 0, signal);
    signal?.throwIfAborted();

    const response = await fetch(session.publishUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/sdp',
        Authorization: `Bearer ${session.token}`,
      },
      body: pc.localDescription?.sdp,
      redirect: 'error',
      signal,
    });
    if (!response.ok) {
      throw new Error(`MediaMTX từ chối truyền phát webcam (${response.status})`);
    }

    const answerSdp = await response.text();
    signal?.throwIfAborted();
    await pc.setRemoteDescription({ type: 'answer', sdp: answerSdp });
    signal?.throwIfAborted();
    const videoSender = pc.getSenders().find((sender) => sender.track?.kind === 'video');
    if (videoSender) scheduleWebcamKeyframes(pc, videoSender);
    return pc;
  } catch (error) {
    pc.close();
    throw error;
  }
}
