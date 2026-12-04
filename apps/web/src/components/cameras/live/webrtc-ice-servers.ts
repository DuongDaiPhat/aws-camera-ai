export function readWebRtcIceServers(): RTCIceServer[] {
  const value = process.env.NEXT_PUBLIC_WEBRTC_ICE_SERVERS?.trim();
  if (!value) return [];
  try {
    const servers: unknown = JSON.parse(value);
    if (!Array.isArray(servers)) return [];
    return servers.filter((server): server is RTCIceServer => {
      const urls: unknown = server?.urls;
      const entries = Array.isArray(urls) ? urls : [urls];
      return (
        entries.length > 0 &&
        entries.every(
          (url) => typeof url === 'string' && /^(stun|stuns|turn|turns):\S+$/i.test(url),
        )
      );
    });
  } catch {
    return [];
  }
}

export function hasWebRtcCandidate(peer: RTCPeerConnection, preferServer: boolean): boolean {
  const sdp = peer.localDescription?.sdp ?? '';
  return preferServer
    ? /^a=candidate:.*\btyp (srflx|relay)\b/m.test(sdp)
    : /^a=candidate:.*\btyp (host|srflx|relay|prflx)\b/m.test(sdp);
}
