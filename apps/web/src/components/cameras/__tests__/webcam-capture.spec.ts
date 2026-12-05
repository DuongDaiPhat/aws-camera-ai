// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { prepareWebcamCapture } from '../source/webcam-capture';

const portraitTrack = { kind: 'video', getSettings: () => ({ width: 720, height: 1280 }) };
const portrait = { getVideoTracks: () => [portraitTrack] } as unknown as MediaStream;
const outputTrack = { stop: vi.fn() };
const output = { getTracks: () => [outputTrack], getVideoTracks: () => [] };
const drawImage = vi.fn();
const captureStream = vi.fn(() => output);

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  Object.defineProperty(HTMLCanvasElement.prototype, 'captureStream', {
    configurable: true,
    value: captureStream,
  });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    fillRect: vi.fn(),
    drawImage,
  } as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
});

afterEach(() => {
  Reflect.deleteProperty(HTMLCanvasElement.prototype, 'captureStream');
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('falls back to the original capture and detaches the failed preview after readiness timeout', async () => {
  vi.mocked(HTMLMediaElement.prototype.play).mockReturnValue(new Promise(() => {}));
  const request = prepareWebcamCapture(portrait);
  await vi.advanceTimersByTimeAsync(1500);
  const capture = await request;
  expect(capture.stream).toBe(portrait);
  expect(capture.watchOrientation).toBeUndefined();
  expect(captureStream).not.toHaveBeenCalled();
  const video = vi.mocked(HTMLMediaElement.prototype.play).mock.contexts[0] as HTMLVideoElement;
  expect(video.srcObject).toBeNull();
  expect(video.pause).toHaveBeenCalledOnce();
});

it('draws decoded portrait frames until the camera capture is released', async () => {
  const capture = await prepareWebcamCapture(portrait);
  const video = vi.mocked(HTMLMediaElement.prototype.play).mock.contexts[0] as HTMLVideoElement;
  Object.defineProperty(video, 'readyState', { value: HTMLMediaElement.HAVE_CURRENT_DATA });
  try {
    expect(drawImage).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(100);
    expect(drawImage).toHaveBeenCalledTimes(3);
  } finally {
    capture.release();
  }
  await vi.advanceTimersByTimeAsync(100);
  expect(drawImage).toHaveBeenCalledTimes(3);
  expect(outputTrack.stop).toHaveBeenCalledOnce();
});

it('requests recovery if rotating to portrait produces no sendable video track', async () => {
  const landscapeTrack = { kind: 'video', getSettings: () => ({ width: 1280, height: 720 }) };
  const source = { getVideoTracks: () => [landscapeTrack] } as unknown as MediaStream;
  const capture = await prepareWebcamCapture(source, true);
  const video = vi.mocked(HTMLMediaElement.prototype.play).mock.contexts[0] as HTMLVideoElement;
  const onFailure = vi.fn();
  const replaceTrack = vi.fn();
  const peer = {
    getSenders: () => [{ track: landscapeTrack, replaceTrack }],
  } as unknown as RTCPeerConnection;
  try {
    expect(capture.stream).toBe(source);
    capture.watchOrientation?.(peer, onFailure);
    Object.defineProperties(video, { videoWidth: { value: 720 }, videoHeight: { value: 1280 } });
    video.dispatchEvent(new Event('resize'));
    expect(captureStream).toHaveBeenCalledOnce();
    expect(onFailure).toHaveBeenCalledOnce();
    expect(replaceTrack).not.toHaveBeenCalled();
  } finally {
    capture.release();
  }
});
