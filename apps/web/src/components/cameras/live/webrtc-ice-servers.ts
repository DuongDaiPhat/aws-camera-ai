export function readWebRtcIceServers(): RTCIceServer[] {
  const value = process.env.NEXT_PUBLIC_WEBRTC_ICE_SERVERS?.trim();
  if (!value) return [];
  const servers: unknown = JSON.parse(value);
  if (!Array.isArray(servers)) throw new Error('Cấu hình máy chủ ICE không hợp lệ.');
  return servers as RTCIceServer[];
}

export function hasWebRtcCandidate(peer: RTCPeerConnection, preferServer: boolean): boolean {
  const sdp = peer.localDescription?.sdp ?? '';
  return preferServer
    ? /^a=candidate:.*\btyp (srflx|relay)\b/m.test(sdp)
    : /^a=candidate:.*\btyp (host|srflx|relay|prflx)\b/m.test(sdp);
}
