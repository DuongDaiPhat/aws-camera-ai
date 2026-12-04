const FRAME_WIDTH = 1280;
const FRAME_HEIGHT = 720;
const FRAME_RATE = 20;
const VIDEO_READY_TIMEOUT_MS = 1500;

export async function prepareWebcamCapture(source: MediaStream, observeOrientation = false) {
  const original = { stream: source, release: () => {}, watchOrientation: undefined };
  const track = source.getVideoTracks?.()[0];
  if (!track) return original;
  const settings = track.getSettings?.() ?? {};
  if (
    !observeOrientation &&
    (!settings.width || !settings.height || settings.width >= settings.height)
  ) {
    return original;
  }

  const canvas = document.createElement('canvas');
  if (typeof canvas.captureStream !== 'function') return original;
  canvas.width = FRAME_WIDTH;
  canvas.height = FRAME_HEIGHT;
  const canvasContext = canvas.getContext('2d');
  if (!canvasContext) return original;
  const context = canvasContext;

  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.srcObject = source;
  let timer: ReturnType<typeof setInterval> | undefined;
  let output: MediaStream | undefined;
  let stopWatching: (() => void) | undefined;
  let released = false;
  const dimensions = () => ({
    width: video.videoWidth || settings.width || 0,
    height: video.videoHeight || settings.height || 0,
  });
  const isPortrait = () => {
    const { width, height } = dimensions();
    return width > 0 && height > width;
  };
  function stopCanvas() {
    clearInterval(timer);
    output?.getTracks().forEach((track) => track.stop());
    output = undefined;
  }

  function release() {
    if (released) return;
    released = true;
    stopWatching?.();
    stopCanvas();
    video.pause();
    video.srcObject = null;
  }

  function startCanvas() {
    const drawFrame = () => {
      const { width, height } = dimensions();
      if (!width || !height) return;
      const scale = Math.min(FRAME_WIDTH / width, FRAME_HEIGHT / height);
      const scaledWidth = width * scale;
      const scaledHeight = height * scale;
      context.fillStyle = '#000';
      context.fillRect(0, 0, FRAME_WIDTH, FRAME_HEIGHT);
      context.drawImage(
        video,
        (FRAME_WIDTH - scaledWidth) / 2,
        (FRAME_HEIGHT - scaledHeight) / 2,
        scaledWidth,
        scaledHeight,
      );
    };
    drawFrame();
    output = canvas.captureStream(FRAME_RATE);
    timer = setInterval(() => {
      if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) drawFrame();
    }, 1000 / FRAME_RATE);
    return output;
  }

  function watchOrientation(peer: RTCPeerConnection, onFailure: () => void) {
    const sender = peer.getSenders?.().find((item) => item.track?.kind === 'video');
    if (!sender || typeof sender.replaceTrack !== 'function') return;
    const replaceTrack = sender.replaceTrack.bind(sender);
    let switching = false;
    async function syncTrack() {
      const portrait = isPortrait();
      if (released || switching || portrait === Boolean(output)) return;
      switching = true;
      try {
        const nextTrack = portrait ? startCanvas().getVideoTracks()[0] : track;
        if (!nextTrack) throw new Error('Webcam chưa có hình ảnh');
        await replaceTrack(nextTrack);
        if (!portrait) stopCanvas();
      } catch {
        if (!released) onFailure();
        return;
      } finally {
        switching = false;
      }
      // A second resize may have arrived while replaceTrack was pending.
      void syncTrack();
    }
    const resize = () => void syncTrack();
    video.addEventListener('resize', resize);
    stopWatching = () => video.removeEventListener('resize', resize);
    resize();
  }

  let readyTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      video.play(),
      new Promise<never>((_, reject) => {
        readyTimer = setTimeout(
          () => reject(new Error('Webcam chưa có khung hình')),
          VIDEO_READY_TIMEOUT_MS,
        );
      }),
    ]);
    return { stream: isPortrait() ? startCanvas() : source, release, watchOrientation };
  } catch {
    release();
    return original;
  } finally {
    clearTimeout(readyTimer);
  }
}
