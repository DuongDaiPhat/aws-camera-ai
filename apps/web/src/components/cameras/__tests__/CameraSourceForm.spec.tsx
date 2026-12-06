// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { CameraSourceForm } from '../CameraSourceForm';
import { testRtspConnection, updateCameraSource } from '@/lib/cameras-client';
import { stopWebcamSession } from '../source/webcam-session-manager';

vi.mock('@/lib/cameras-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/cameras-client')>();
  return {
    ...actual,
    updateCameraSource: vi.fn(),
    testRtspConnection: vi.fn(),
  };
});

vi.mock('../source/webcam-session-manager', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../source/webcam-session-manager')>();
  return {
    ...actual,
    stopWebcamSession: vi.fn(),
  };
});

vi.mock('../VideoSourceUploader', () => ({
  VideoSourceUploader: ({
    initialFileName,
    isAdmin,
    onSourceUpdated,
  }: {
    initialFileName?: string | null;
    isAdmin: boolean;
    onSourceUpdated: () => void;
  }) => (
    <div>
      <span>Chọn file video mẫu</span>
      <span>Tự động phát lặp lại liên tục</span>
      {isAdmin && <button onClick={onSourceUpdated}>Lưu và kích hoạt nguồn Video</button>}
      {initialFileName && <span>{initialFileName}</span>}
    </div>
  ),
}));

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('CameraSourceForm component (Slice CAM)', () => {
  it('hien thi day du 3 tab nguon va form RTSP mac dinh', () => {
    const html = renderToStaticMarkup(
      <CameraSourceForm
        cameraId="c1"
        slug="cam_cong_chinh"
        initialSourceType="RTSP"
        initialRtspUrl="rtsp://admin:***@192.168.1.100:554/stream1"
        isAdmin={true}
        onSourceUpdated={vi.fn()}
      />,
    );

    expect(html).toContain('Nguồn RTSP Trực tiếp');
    expect(html).toContain('Webcam Trình duyệt (WHIP)');
    expect(html).toContain('Phát lặp từ File Video');
    expect(html).toContain('RTSP Stream URL');
    expect(html).toContain('TCP (Độ tin cậy cao, khuyên dùng)');
    expect(html).toContain('Lưu cấu hình RTSP');
    expect(html).toContain('Kiểm tra kết nối');
  });

  it('an nut luu khi khong phai ADMIN', () => {
    const html = renderToStaticMarkup(
      <CameraSourceForm
        cameraId="c1"
        slug="cam_cong_chinh"
        initialSourceType="RTSP"
        isAdmin={false}
        onSourceUpdated={vi.fn()}
      />,
    );

    expect(html).not.toContain('Lưu cấu hình RTSP');
    expect(html).not.toContain('Kiểm tra kết nối');
  });

  it('hien thi WebcamPublisher khi initialSourceType la BROWSER_WEBCAM', () => {
    const html = renderToStaticMarkup(
      <CameraSourceForm
        cameraId="c1"
        slug="cam_cong_chinh"
        initialSourceType="BROWSER_WEBCAM"
        isAdmin={true}
        onSourceUpdated={vi.fn()}
      />,
    );

    expect(html).toContain('Chọn thiết bị Webcam');
    expect(html).toContain('Bật xem trước Webcam');
  });

  it('hien thi VideoSourceUploader khi initialSourceType la VIDEO_FILE', () => {
    const html = renderToStaticMarkup(
      <CameraSourceForm
        cameraId="c1"
        slug="cam_cong_chinh"
        initialSourceType="VIDEO_FILE"
        initialVideoFileName="demo.mp4"
        isAdmin={true}
        onSourceUpdated={vi.fn()}
      />,
    );

    expect(html).toContain('Chọn file video mẫu');
    expect(html).toContain('Tự động phát lặp lại liên tục');
    expect(html).toContain('Lưu và kích hoạt nguồn Video');
    expect(html).toContain('demo.mp4');
  });
});

describe('CameraSourceForm interactive RTSP and tab workflows', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
  });

  it('submits RTSP config, tests connections across masked/success/fail/error states, and switches tabs', async () => {
    const onSourceUpdated = vi.fn();

    await act(async () => {
      root.render(
        <CameraSourceForm
          cameraId="c1"
          slug="cam_cong_chinh"
          initialSourceType="RTSP"
          initialRtspUrl="rtsp://admin:***@192.168.1.100:554/stream1"
          isAdmin={true}
          onSourceUpdated={onSourceUpdated}
        />,
      );
    });

    // Test masked URL blocks API call
    const testBtn = () =>
      Array.from(host.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Kiểm tra kết nối'),
      ) as HTMLButtonElement;
    await act(async () => {
      testBtn().click();
    });
    expect(testRtspConnection).not.toHaveBeenCalled();
    expect(host.textContent).toContain('URL đang che mật khẩu');

    // Update RTSP URL & select UDP
    const urlInput = host.querySelector('input[type="text"]') as HTMLInputElement;
    const udpRadio = host.querySelector('input[type="radio"][value="UDP"]') as HTMLInputElement;
    const tcpRadio = host.querySelector('input[type="radio"][value="TCP"]') as HTMLInputElement;
    await act(async () => {
      setInputValue(urlInput, 'rtsp://admin:pass123@192.168.1.100:554/stream1');
      udpRadio.click();
    });
    expect(udpRadio.checked).toBe(true);

    // Test connection success with latency, without latency, failure response, Error catch, and fallback catch
    vi.mocked(testRtspConnection)
      .mockResolvedValueOnce({ success: true, message: 'OK', latencyMs: 42 })
      .mockResolvedValueOnce({ success: true, message: 'OK no ms', latencyMs: null })
      .mockResolvedValueOnce({ success: false, message: 'Refused', latencyMs: null })
      .mockRejectedValueOnce(new Error('Network down'))
      .mockRejectedValueOnce('raw');

    await act(async () => testBtn().click());
    expect(host.textContent).toContain('OK (42 ms)');

    await act(async () => testBtn().click());
    expect(host.textContent).toContain('OK no ms');

    await act(async () => testBtn().click());
    expect(host.textContent).toContain('Refused');

    await act(async () => testBtn().click());
    expect(host.textContent).toContain('Network down');

    await act(async () => testBtn().click());
    expect(host.textContent).toContain('Không thể kiểm tra kết nối RTSP.');

    // Save RTSP success, Error reject, and fallback reject
    await act(async () => tcpRadio.click());
    const form = host.querySelector('form') as HTMLFormElement;
    vi.mocked(updateCameraSource)
      .mockResolvedValueOnce({} as never)
      .mockRejectedValueOnce(new Error('Save rejected'))
      .mockRejectedValueOnce('raw');

    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(updateCameraSource).toHaveBeenCalledWith('c1', {
      sourceType: 'RTSP',
      rtspUrl: 'rtsp://admin:pass123@192.168.1.100:554/stream1',
      transport: 'TCP',
      videoLoop: true,
    });
    expect(stopWebcamSession).toHaveBeenCalledWith('c1');
    expect(onSourceUpdated).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain('Đã cập nhật nguồn phát RTSP thành công!');

    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(host.textContent).toContain('Save rejected');

    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(host.textContent).toContain('Lỗi khi cập nhật cấu hình RTSP');

    // Switch sub-tabs -> VIDEO_FILE calls stopWebcamSession via onSourceUpdated, then WEBCAM & RTSP
    const videoTab = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Phát lặp từ File Video'),
    ) as HTMLButtonElement;
    const webcamTab = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Webcam Trình duyệt'),
    ) as HTMLButtonElement;
    const rtspTab = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Nguồn RTSP Trực tiếp'),
    ) as HTMLButtonElement;

    await act(async () => videoTab.click());
    const mockSaveVideo = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Lưu và kích hoạt nguồn Video'),
    ) as HTMLButtonElement;
    await act(async () => mockSaveVideo.click());
    expect(stopWebcamSession).toHaveBeenCalledTimes(2);
    expect(onSourceUpdated).toHaveBeenCalledTimes(2);

    await act(async () => webcamTab.click());
    expect(host.textContent).toContain('Chọn thiết bị Webcam');
    await act(async () => rtspTab.click());
    expect(host.textContent).toContain('RTSP Stream URL');
  });
});
