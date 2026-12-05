// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { WebcamPublisher } from '../WebcamPublisher';
import { openWebcamStream, stopAllWebcamSessions } from '../source/webcam-session-manager';

describe('WebcamPublisher component', () => {
  it('hien thi dung cac thanh phan preview webcam va nut bam', () => {
    const html = renderToStaticMarkup(
      <WebcamPublisher cameraId="c1" slug="cam_webcam" isAdmin={true} onSourceUpdated={vi.fn()} />,
    );

    expect(html).toContain('Chọn thiết bị Webcam');
    expect(html).toContain('Bật xem trước Webcam');
    expect(html).toContain(
      'Luồng phát webcam trực tiếp từ trình duyệt sử dụng giao thức WebRTC (WHIP)',
    );
  });

  it('uses the rear camera choice and refreshes webcam labels after capture permission', async () => {
    const track = { stop: vi.fn() };
    const stream = { active: true, getTracks: () => [track] } as unknown as MediaStream;
    const getUserMedia = vi.fn(async () => stream);
    const enumerateDevices = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValue([{ kind: 'videoinput', deviceId: 'rear-id', label: 'Rear device' }]);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const mediaDescriptor = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia,
        enumerateDevices,
      },
    });
    vi.stubGlobal('isSecureContext', true);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(<WebcamPublisher cameraId="mobile" slug="cam_mobile" isAdmin />),
      );
      const select = host.querySelector('select')!;
      expect(select.textContent).toContain('Camera sau');
      await act(async () => {
        select.value = 'environment';
        select.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await act(async () => host.querySelector<HTMLButtonElement>('button')!.click());
      expect(getUserMedia).toHaveBeenCalledWith({
        video: expect.objectContaining({ facingMode: { ideal: 'environment' } }),
      });
      expect(select.textContent).toContain('Rear device');
      expect(enumerateDevices).toHaveBeenCalledTimes(2);
    } finally {
      await act(async () => root.unmount());
      stopAllWebcamSessions();
      host.remove();
      if (mediaDescriptor) Object.defineProperty(navigator, 'mediaDevices', mediaDescriptor);
      else Reflect.deleteProperty(navigator, 'mediaDevices');
      vi.unstubAllGlobals();
    }
  });

  it('explains HTTPS requirements before requesting capture from an insecure origin', async () => {
    vi.stubGlobal('isSecureContext', false);
    try {
      await expect(openWebcamStream('', 'user')).rejects.toThrow('HTTPS');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('selects an unlabeled external webcam, previews it and stops capture on request', async () => {
    const track = { stop: vi.fn() };
    const stream = { active: true, getTracks: () => [track] };
    const getUserMedia = vi.fn(async () => stream);
    const descriptor = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia,
        enumerateDevices: vi.fn(async () => [
          { kind: 'audioinput', deviceId: 'mic', label: 'Microphone' },
          { kind: 'videoinput', deviceId: 'usb', label: '' },
        ]),
      },
    });
    const host = document.createElement('div');
    const root = createRoot(host);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    try {
      await act(async () =>
        root.render(<WebcamPublisher cameraId="external" slug="cam_external" isAdmin={false} />),
      );
      const select = host.querySelector('select')!;
      expect(select.textContent).toContain('Camera 1');
      expect(select.textContent).not.toContain('Microphone');
      await act(async () => {
        select.value = 'device:usb';
        select.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await act(async () => host.querySelector('button')!.click());
      expect(getUserMedia).toHaveBeenCalledWith({
        video: expect.objectContaining({ deviceId: { exact: 'usb' } }),
      });
      expect(host.querySelector('video')!.srcObject).toBe(stream);
      expect(select.disabled).toBe(true);
      expect(host.textContent).not.toContain('Bắt đầu truyền phát WHIP');
      await act(async () => host.querySelector('button')!.click());
      expect(track.stop).toHaveBeenCalledOnce();
      expect(host.querySelector('video')!.srcObject).toBeNull();
      expect(select.disabled).toBe(false);
    } finally {
      await act(async () => root.unmount());
      stopAllWebcamSessions();
      if (descriptor) Object.defineProperty(navigator, 'mediaDevices', descriptor);
      else Reflect.deleteProperty(navigator, 'mediaDevices');
      vi.unstubAllGlobals();
    }
  });
});
