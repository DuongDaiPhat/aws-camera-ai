// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { deleteCameraVideo, uploadCameraVideo } from '@/lib/cameras-client';
import {
  formatVideoDuration,
  validateVideoFile,
  VideoSourceUploader,
} from '../VideoSourceUploader';

vi.mock('@/lib/cameras-client', () => ({
  uploadCameraVideo: vi.fn(),
  deleteCameraVideo: vi.fn(),
}));

describe('VideoSourceUploader component', () => {
  it('hien thi hop chon file, tuy chon phat lap va nut luu cho ADMIN', () => {
    const html = renderToStaticMarkup(
      <VideoSourceUploader
        cameraId="c1"
        initialLoop={true}
        initialFileName="test_traffic.mp4"
        isAdmin={true}
        onSourceUpdated={vi.fn()}
      />,
    );

    expect(html).toContain('Chọn file video mẫu');
    expect(html).toContain('test_traffic.mp4');
    expect(html).toContain('Tự động phát lặp lại liên tục (Infinite Loop)');
    expect(html).toContain('Lưu và kích hoạt nguồn Video');
    expect(html).toContain('Tiến độ tải lên');
  });

  it('an nut luu khi nguoi dung khong phai ADMIN', () => {
    const html = renderToStaticMarkup(
      <VideoSourceUploader
        cameraId="c1"
        initialLoop={true}
        isAdmin={false}
        onSourceUpdated={vi.fn()}
      />,
    );

    expect(html).toContain('Chọn file video mẫu');
    expect(html).not.toContain('Lưu và kích hoạt nguồn Video');
  });

  it('tu choi dinh dang video khong duoc backend ho tro', () => {
    const file = new File(['not-video'], 'sample.avi', { type: 'video/x-msvideo' });
    expect(validateVideoFile(file)).toContain('MP4 hoặc MKV');
  });

  it('tu choi video vuot qua 500MB', () => {
    const file = { name: 'large.mp4', size: 500 * 1024 * 1024 + 1, type: 'video/mp4' } as File;
    expect(validateVideoFile(file)).toContain('500MB');
  });

  it('dinh dang duration theo phut va giay', () => {
    expect(formatVideoDuration(125)).toBe('02:05');
  });
});

describe('VideoSourceUploader interactive flows', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    Object.assign(URL, {
      createObjectURL: vi.fn(() => 'blob:video-preview'),
      revokeObjectURL: vi.fn(),
    });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
    vi.restoreAllMocks();
  });

  function setFile(input: HTMLInputElement, file: File | null) {
    Object.defineProperty(input, 'files', {
      value: file ? [file] : [],
      configurable: true,
    });
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }

  it('validates file changes, extracts metadata duration, toggles loop, uploads, and deletes video', async () => {
    const onSourceUpdated = vi.fn();
    let capturedVideoEl: HTMLVideoElement | null = null;
    const origCreateElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation(((tagName: string) => {
      const el = origCreateElement(tagName);
      if (tagName === 'video') capturedVideoEl = el as HTMLVideoElement;
      return el;
    }) as typeof document.createElement);

    await act(async () => {
      root.render(
        <VideoSourceUploader cameraId="c1" isAdmin={true} onSourceUpdated={onSourceUpdated} />,
      );
    });

    const fileInput = host.querySelector('input[type="file"]') as HTMLInputElement;

    // Empty files noop
    await act(async () => {
      setFile(fileInput, null);
    });

    // Invalid extension triggers validation error
    await act(async () => {
      setFile(fileInput, new File(['bad'], 'bad.avi', { type: 'video/x-msvideo' }));
    });
    expect(host.textContent).toContain('Chỉ hỗ trợ file video MP4 hoặc MKV.');

    // Valid MKV file triggers metadata extraction
    const validFile = new File(['video-bytes'], 'clip.mkv', { type: 'video/mkv' });
    await act(async () => {
      setFile(fileInput, validFile);
    });
    expect(host.textContent).toContain('clip.mkv');

    if (capturedVideoEl) {
      Object.defineProperty(capturedVideoEl, 'duration', { value: 65, configurable: true });
      await act(async () => {
        capturedVideoEl?.onloadedmetadata?.(new Event('loadedmetadata'));
      });
      expect(host.textContent).toContain('01:05');

      await act(async () => {
        capturedVideoEl?.onerror?.('err');
      });
    }

    // Toggle loop checkbox
    const loopCheckbox = host.querySelector('input[type="checkbox"]') as HTMLInputElement;
    await act(async () => {
      loopCheckbox.click();
    });
    expect(loopCheckbox.checked).toBe(false);

    // Upload fails first (Error + fallback), then succeeds with progress callback
    const uploadBtn = () =>
      Array.from(host.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Lưu và kích hoạt nguồn Video'),
      ) as HTMLButtonElement;

    vi.mocked(uploadCameraVideo).mockRejectedValueOnce(new Error('Upload limit'));
    await act(async () => uploadBtn().click());
    expect(host.textContent).toContain('Upload limit');

    vi.mocked(uploadCameraVideo).mockRejectedValueOnce('raw');
    await act(async () => uploadBtn().click());
    expect(host.textContent).toContain('Không thể tải video lên.');

    vi.mocked(uploadCameraVideo).mockImplementationOnce(async (_id, _f, _loop, onProgress) => {
      onProgress?.(50);
      return { videoOriginalName: 'uploaded_clip.mkv' } as never;
    });
    await act(async () => uploadBtn().click());
    expect(host.textContent).toContain('Đã tải video lên và cập nhật nguồn phát thành công.');
    expect(host.textContent).toContain('uploaded_clip.mkv');
    expect(onSourceUpdated).toHaveBeenCalledTimes(1);

    // Delete error (Error + fallback) then success
    const deleteBtn = () =>
      Array.from(host.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Xóa video hiện tại'),
      ) as HTMLButtonElement;

    vi.mocked(deleteCameraVideo).mockRejectedValueOnce(new Error('Delete locked'));
    await act(async () => deleteBtn().click());
    expect(host.textContent).toContain('Delete locked');

    vi.mocked(deleteCameraVideo).mockRejectedValueOnce('raw');
    await act(async () => deleteBtn().click());
    expect(host.textContent).toContain('Không thể xóa video nguồn phát.');

    vi.mocked(deleteCameraVideo).mockResolvedValueOnce(undefined);
    await act(async () => deleteBtn().click());
    expect(host.textContent).toContain('Đã xóa video nguồn phát.');
    expect(onSourceUpdated).toHaveBeenCalledTimes(2);
  });
});
