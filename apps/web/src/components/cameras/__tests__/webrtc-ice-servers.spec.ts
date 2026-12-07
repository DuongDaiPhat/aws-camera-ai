import { afterEach, describe, expect, it } from 'vitest';
import { hasWebRtcCandidate, readWebRtcIceServers } from '../live/webrtc-ice-servers';

describe('webrtc-ice-servers', () => {
  const originalEnv = process.env.NEXT_PUBLIC_WEBRTC_ICE_SERVERS;

  afterEach(() => {
    if (originalEnv === undefined) {
      delete process.env.NEXT_PUBLIC_WEBRTC_ICE_SERVERS;
    } else {
      process.env.NEXT_PUBLIC_WEBRTC_ICE_SERVERS = originalEnv;
    }
  });

  it('returns [] when env var is missing, blank, invalid JSON, or not an array', () => {
    delete process.env.NEXT_PUBLIC_WEBRTC_ICE_SERVERS;
    expect(readWebRtcIceServers()).toEqual([]);

    process.env.NEXT_PUBLIC_WEBRTC_ICE_SERVERS = '   ';
    expect(readWebRtcIceServers()).toEqual([]);

    process.env.NEXT_PUBLIC_WEBRTC_ICE_SERVERS = '{bad json';
    expect(readWebRtcIceServers()).toEqual([]);

    process.env.NEXT_PUBLIC_WEBRTC_ICE_SERVERS = '{"urls":"stun:stun.l.google.com:19302"}';
    expect(readWebRtcIceServers()).toEqual([]);
  });

  it('filters valid STUN/STUNS/TURN/TURNS entries and drops invalid entries', () => {
    process.env.NEXT_PUBLIC_WEBRTC_ICE_SERVERS = JSON.stringify([
      { urls: 'stun:stun.l.google.com:19302' },
      {
        urls: ['turn:turn.example.com:3478?transport=udp', 'turns:turn.example.com:5349'],
        username: 'u1',
        credential: 'p1',
      },
      { urls: 'stuns:secure-stun.example.com:5349' },
      { urls: 'http://invalid.example.com' },
      { urls: [] },
      { urls: ['stun:valid.example.com:3478', 'ftp://bad.example.com'] },
      null,
      {},
    ]);

    expect(readWebRtcIceServers()).toEqual([
      { urls: 'stun:stun.l.google.com:19302' },
      {
        urls: ['turn:turn.example.com:3478?transport=udp', 'turns:turn.example.com:5349'],
        username: 'u1',
        credential: 'p1',
      },
      { urls: 'stuns:secure-stun.example.com:5349' },
    ]);
  });

  it('checks SDP ICE candidates according to preferServer flag', () => {
    const noSdpPeer = {} as RTCPeerConnection;
    expect(hasWebRtcCandidate(noSdpPeer, false)).toBe(false);
    expect(hasWebRtcCandidate(noSdpPeer, true)).toBe(false);

    const hostOnlyPeer = {
      localDescription: {
        sdp: 'v=0\r\na=candidate:1 1 udp 2130706431 192.168.1.10 50000 typ host\r\n',
      },
    } as unknown as RTCPeerConnection;
    expect(hasWebRtcCandidate(hostOnlyPeer, false)).toBe(true);
    expect(hasWebRtcCandidate(hostOnlyPeer, true)).toBe(false);

    const srflxPeer = {
      localDescription: {
        sdp: 'v=0\r\na=candidate:2 1 udp 1694498815 203.0.113.5 51000 typ srflx raddr 192.168.1.10\r\n',
      },
    } as unknown as RTCPeerConnection;
    expect(hasWebRtcCandidate(srflxPeer, true)).toBe(true);

    const relayPeer = {
      localDescription: {
        sdp: 'v=0\r\na=candidate:3 1 tcp 33562623 198.51.100.2 3478 typ relay\r\n',
      },
    } as unknown as RTCPeerConnection;
    expect(hasWebRtcCandidate(relayPeer, true)).toBe(true);
  });
});
