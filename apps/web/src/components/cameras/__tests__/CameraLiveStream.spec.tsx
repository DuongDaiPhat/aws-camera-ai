// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CameraLiveStream } from '../CameraLiveStream';
import * as reader from '../live/camera-reader';
import type { LiveStreamSnapshot } from '../live/camera-reader';

vi.mock('../live/camera-reader', async (original) => ({
  ...(await original<typeof reader>()),
  subscribeCameraRead: vi.fn(),
  refreshCameraReadUrl: vi.fn(),
  retryCameraRead: vi.fn(),
}));
let root: Root, host: HTMLDivElement;
let emit: (snapshot: LiveStreamSnapshot) => void;
const status = vi.fn();
const stop = vi.fn();
beforeEach(async () => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
    value: true,
    configurable: true,
  });
  vi.mocked(reader.subscribeCameraRead).mockImplementation((_address, listener) => {
    emit = listener;
    listener({ status: 'connecting', stream: null });
    return stop;
  });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () =>
    root.render(
      <CameraLiveStream
        streamUrl="http://localhost:8889/cam/?token=private"
        title="Camera thử nghiệm"
        onStatusChange={status}
      />,
    ),
  );
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('shows localized connection errors and never embeds the server error page', async () => {
  expect(host.querySelector('iframe')).toBeNull();
  expect(host.textContent).toContain('Đang kết nối camera');
  await act(async () => emit({ status: 'unavailable', stream: null }));
  expect(host.textContent).toContain('Chưa nhận được tín hiệu camera');
  expect(host.textContent).toContain('tự thử lại');
  expect(host.textContent).not.toContain('stream not found');
  expect(status).toHaveBeenLastCalledWith('unavailable');
});

it('preserves live status across short stalls and reconnects if playback stops', async () => {
  const stream = {} as MediaStream;
  await act(async () => emit({ status: 'live', stream }));
  expect(status).toHaveBeenLastCalledWith('connecting');
  const video = host.querySelector('video')!;
  expect(video.srcObject).toBe(stream);
  await act(async () => video.dispatchEvent(new Event('playing')));
  expect(status).toHaveBeenLastCalledWith('live');
  expect(host.querySelector('[role=status]')).toBeNull();
  await act(async () => video.dispatchEvent(new Event('waiting')));
  await act(async () => vi.advanceTimersByTimeAsync(500));
  expect(status).toHaveBeenLastCalledWith('live');
  await act(async () => video.dispatchEvent(new Event('playing')));
  await act(async () => vi.advanceTimersByTimeAsync(1500));
  expect(status).toHaveBeenLastCalledWith('live');
  await act(async () => video.dispatchEvent(new Event('stalled')));
  await act(async () => vi.advanceTimersByTimeAsync(1500));
  expect(status).toHaveBeenLastCalledWith('connecting');
  await act(async () => vi.advanceTimersByTimeAsync(10000));
  expect(reader.retryCameraRead).toHaveBeenCalled();
});

it('offers manual playback when the browser blocks autoplay', async () => {
  const selectTile = vi.fn();
  await act(async () =>
    root.render(
      <div onClick={selectTile}>
        <CameraLiveStream
          streamUrl="http://localhost:8889/cam/?token=private"
          title="Camera thử nghiệm"
          onStatusChange={status}
        />
      </div>,
    ),
  );
  vi.mocked(HTMLMediaElement.prototype.play).mockRejectedValueOnce(
    new DOMException('User action required', 'NotAllowedError'),
  );
  await act(async () => emit({ status: 'live', stream: {} as MediaStream }));
  const button = host.querySelector('button')!;
  expect(button.textContent).toBe('Chạm để phát');
  await act(async () => vi.advanceTimersByTimeAsync(11_000));
  expect(reader.retryCameraRead).not.toHaveBeenCalled();
  await act(async () => button.click());
  expect(selectTile).not.toHaveBeenCalled();
  await act(async () => host.querySelector('video')!.dispatchEvent(new Event('playing')));
  expect(status).toHaveBeenLastCalledWith('live');
});

it('cancels a pending stall as soon as a new frame is decoded', async () => {
  const video = host.querySelector('video')!;
  let decoded!: VideoFrameRequestCallback;
  video.requestVideoFrameCallback = (callback) => {
    decoded = callback;
    return 1;
  };
  video.cancelVideoFrameCallback = vi.fn();
  await act(async () => emit({ status: 'live', stream: {} as MediaStream }));
  expect(host.querySelector('[role=status]')).toBeNull();
  await act(async () => decoded(0, {} as VideoFrameCallbackMetadata));
  expect(status).toHaveBeenLastCalledWith('live');

  await act(async () => video.dispatchEvent(new Event('waiting')));
  await act(async () => vi.advanceTimersByTimeAsync(1000));
  await act(async () => decoded(0, {} as VideoFrameCallbackMetadata));
  await act(async () => vi.advanceTimersByTimeAsync(600));
  expect(status).toHaveBeenLastCalledWith('live');
  expect(reader.retryCameraRead).not.toHaveBeenCalled();
});

it('resumes the same receiver with no playback watchdog while parked', async () => {
  const stream = {} as MediaStream;
  const render = (suspended: boolean) =>
    act(async () =>
      root.render(
        <CameraLiveStream
          streamUrl="http://localhost:8889/cam/?token=private"
          title="Camera thử nghiệm"
          suspended={suspended}
          poster="/last-incident.jpg"
          onStatusChange={status}
        />,
      ),
    );
  await act(async () => emit({ status: 'live', stream }));
  const video = host.querySelector('video')!;
  await act(async () => video.dispatchEvent(new Event('playing')));
  await render(true);
  expect(video.pause).toHaveBeenCalledOnce();
  expect(video.srcObject).toBe(stream);
  await act(async () => video.dispatchEvent(new Event('waiting')));
  await act(async () => vi.advanceTimersByTimeAsync(20_000));
  expect(reader.retryCameraRead).not.toHaveBeenCalled();
  await render(false);
  expect(video.srcObject).toBe(stream);
  expect(host.querySelector('[role=status]')).toBeNull();
  expect(video.getAttribute('poster')).toBe('/last-incident.jpg');
  expect(reader.subscribeCameraRead).toHaveBeenCalledOnce();
  expect(stop).not.toHaveBeenCalled();
});

it('detects a frozen video even when the browser does not emit waiting', async () => {
  await act(async () => emit({ status: 'live', stream: {} as MediaStream }));
  await act(async () => host.querySelector('video')!.dispatchEvent(new Event('playing')));
  await act(async () => vi.advanceTimersByTimeAsync(11000));
  expect(reader.retryCameraRead).toHaveBeenCalled();
});

it('renews the read token without replacing a playing video or subscribing twice', async () => {
  const stream = {} as MediaStream;
  await act(async () => emit({ status: 'live', stream }));
  const video = host.querySelector('video')!;
  await act(async () => video.dispatchEvent(new Event('playing')));
  await act(async () =>
    root.render(
      <CameraLiveStream
        streamUrl="http://localhost:8889/cam/?token=renewed"
        title="Camera thử nghiệm"
        onStatusChange={status}
      />,
    ),
  );
  expect(host.querySelector('video')).toBe(video);
  expect(video.srcObject).toBe(stream);
  expect(reader.subscribeCameraRead).toHaveBeenCalledOnce();
  expect(reader.refreshCameraReadUrl).toHaveBeenLastCalledWith(
    'http://localhost:8889/cam/?token=renewed',
  );
  expect(status).toHaveBeenLastCalledWith('live');
});

it('does not restart a playing camera while its browser tab is hidden', async () => {
  await act(async () => emit({ status: 'live', stream: {} as MediaStream }));
  await act(async () => host.querySelector('video')!.dispatchEvent(new Event('playing')));
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  await act(async () => vi.advanceTimersByTimeAsync(11000));
  expect(reader.retryCameraRead).not.toHaveBeenCalled();
});

it('reports portrait metadata and retries when playing video emits an error', async () => {
  const onAspectChange = vi.fn();
  await act(async () =>
    root.render(
      <CameraLiveStream
        streamUrl="http://localhost:8889/cam/?token=private"
        title="Camera dọc"
        onStatusChange={status}
        onAspectChange={onAspectChange}
      />,
    ),
  );
  await act(async () => emit({ status: 'live', stream: {} as MediaStream }));
  const video = host.querySelector('video')!;
  await act(async () => video.dispatchEvent(new Event('loadedmetadata')));
  expect(onAspectChange).not.toHaveBeenCalled();
  Object.defineProperties(video, { videoWidth: { value: 720 }, videoHeight: { value: 1280 } });
  await act(async () => video.dispatchEvent(new Event('loadedmetadata')));
  expect(onAspectChange).toHaveBeenCalledWith(720 / 1280);
  await act(async () => video.dispatchEvent(new Event('playing')));
  expect(status).toHaveBeenLastCalledWith('live');
  await act(async () => video.dispatchEvent(new Event('error')));
  expect(status).toHaveBeenLastCalledWith('connecting');
  expect(reader.retryCameraRead).toHaveBeenCalledWith('http://localhost:8889/cam/?token=private');
});

it('uses decoded frames to keep a live stream active and cancels the callback on replacement', async () => {
  const video = host.querySelector('video')!;
  const request = vi
    .fn<(callback: () => void) => number>()
    .mockReturnValueOnce(1)
    .mockReturnValue(2);
  const cancel = vi.fn();
  Object.defineProperties(video, {
    requestVideoFrameCallback: { value: request },
    cancelVideoFrameCallback: { value: cancel },
  });
  await act(async () => emit({ status: 'live', stream: {} as MediaStream }));
  await act(async () => video.dispatchEvent(new Event('playing')));
  await act(async () => vi.advanceTimersByTimeAsync(9_000));
  await act(async () => request.mock.calls[0][0]());
  await act(async () => vi.advanceTimersByTimeAsync(9_000));
  expect(reader.retryCameraRead).not.toHaveBeenCalled();
  await act(async () => vi.advanceTimersByTimeAsync(1_000));
  expect(reader.retryCameraRead).toHaveBeenCalledOnce();
  await act(async () => emit({ status: 'unavailable', stream: null }));
  expect(cancel).toHaveBeenCalledWith(2);
});
