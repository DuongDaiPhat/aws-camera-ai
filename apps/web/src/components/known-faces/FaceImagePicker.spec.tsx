// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SelectionDetails } from '@/lib/known-faces-client';
import { FaceImagePreview } from './FaceImagePicker';

describe('FaceImagePreview', () => {
  let host: HTMLDivElement;
  let root: Root;
  let createObjectUrlSpy: ReturnType<typeof vi.fn>;
  let revokeObjectUrlSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
      value: true,
      configurable: true,
    });
    createObjectUrlSpy = vi.fn(() => 'blob:mock-face-1');
    revokeObjectUrlSpy = vi.fn();
    vi.stubGlobal('URL', {
      createObjectURL: createObjectUrlSpy,
      revokeObjectURL: revokeObjectUrlSpy,
    });
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  it('creates and revokes object URL for preview image and handles removal', async () => {
    const file = new File(['img'], 'portrait.jpg', { type: 'image/jpeg' });
    const onSelect = vi.fn();
    const onRemove = vi.fn();

    await act(async () => {
      root.render(
        <FaceImagePreview
          file={file}
          selected={null}
          onSelect={onSelect}
          onRemove={onRemove}
          disabled={false}
        />,
      );
    });

    expect(createObjectUrlSpy).toHaveBeenCalledWith(file);
    const img = host.querySelector('img')!;
    expect(img.getAttribute('src')).toBe('blob:mock-face-1');
    expect(img.getAttribute('alt')).toBe('Ảnh đăng ký portrait.jpg');
    expect(host.textContent).toContain('portrait.jpg');
    expect(host.querySelector('[role="alert"]')).toBeNull();

    const removeBtn = Array.from(host.querySelectorAll('button')).find(
      (btn) => btn.textContent === 'Bỏ ảnh',
    )!;
    await act(async () => {
      removeBtn.click();
    });
    expect(onRemove).toHaveBeenCalledTimes(1);

    await act(async () => root.unmount());
    expect(revokeObjectUrlSpy).toHaveBeenCalledWith('blob:mock-face-1');
  });

  it('renders NO_FACE_DETECTED alert when details report no face', async () => {
    const file = new File(['img'], 'blank.png', { type: 'image/png' });
    const details: SelectionDetails['images'][number] = {
      imageIndex: 0,
      code: 'NO_FACE_DETECTED',
      faces: [],
    };

    await act(async () => {
      root.render(
        <FaceImagePreview
          file={file}
          selected={null}
          details={details}
          onSelect={vi.fn()}
          onRemove={vi.fn()}
          disabled={false}
        />,
      );
    });

    const alert = host.querySelector('[role="alert"]')!;
    expect(alert.textContent).toContain('Không tìm thấy khuôn mặt. Hãy thay ảnh.');
    expect(host.textContent).not.toContain('Hãy chọn đúng khuôn mặt.');
  });

  it('renders selectable bounding boxes, selection status, and disabled state', async () => {
    const file = new File(['img'], 'group.webp', { type: 'image/webp' });
    const onSelect = vi.fn();
    const details: SelectionDetails['images'][number] = {
      imageIndex: 0,
      code: 'MULTIPLE_FACES',
      faces: [
        { faceIndex: 0, boundingBox: { x: 0.1, y: 0.2, width: 0.25, height: 0.3 } },
        { faceIndex: 1, boundingBox: { x: 0.5, y: 0.2, width: 0.2, height: 0.25 } },
      ],
    };

    await act(async () => {
      root.render(
        <FaceImagePreview
          file={file}
          selected={null}
          details={details}
          onSelect={onSelect}
          onRemove={vi.fn()}
          disabled={false}
        />,
      );
    });

    expect(host.textContent).toContain('Hãy chọn đúng khuôn mặt.');
    const faceButtons = host.querySelectorAll('button[aria-pressed]');
    expect(faceButtons).toHaveLength(2);
    expect(faceButtons[0].getAttribute('aria-pressed')).toBe('false');
    expect(faceButtons[0].getAttribute('aria-label')).toBe('Chọn khuôn mặt 1 trong group.webp');
    expect((faceButtons[0] as HTMLButtonElement).style.left).toBe('10%');
    expect((faceButtons[0] as HTMLButtonElement).style.top).toBe('20%');
    expect((faceButtons[0] as HTMLButtonElement).style.width).toBe('25%');
    expect((faceButtons[0] as HTMLButtonElement).style.height).toBe('30%');

    await act(async () => {
      (faceButtons[1] as HTMLButtonElement).click();
    });
    expect(onSelect).toHaveBeenCalledWith(1);

    await act(async () => {
      root.render(
        <FaceImagePreview
          file={file}
          selected={1}
          details={details}
          onSelect={onSelect}
          onRemove={vi.fn()}
          disabled={true}
        />,
      );
    });

    const updatedButtons = host.querySelectorAll('button[aria-pressed]');
    expect(updatedButtons[1].getAttribute('aria-pressed')).toBe('true');
    expect(updatedButtons[1].textContent).toContain('✓ 2');
    expect((updatedButtons[1] as HTMLButtonElement).disabled).toBe(true);
    expect(host.textContent).toContain('Đã chọn mặt 2.');
    const removeBtn = Array.from(host.querySelectorAll('button')).find(
      (btn) => btn.textContent === 'Bỏ ảnh',
    ) as HTMLButtonElement;
    expect(removeBtn.disabled).toBe(true);
  });
});
