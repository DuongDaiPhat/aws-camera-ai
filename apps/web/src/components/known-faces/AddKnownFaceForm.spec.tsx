// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '@/lib/api-client';
import type { HouseholdMember } from '@/lib/household-client';
import { registerKnownFace, type KnownFace } from '@/lib/known-faces-client';
import { AddKnownFaceForm } from './AddKnownFaceForm';

vi.mock('@/lib/known-faces-client', async (original) => {
  const actual = await original<typeof import('@/lib/known-faces-client')>();
  return {
    ...actual,
    registerKnownFace: vi.fn(),
  };
});

function setNativeValue(el: HTMLInputElement | HTMLSelectElement, value: string) {
  const proto =
    el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

function attachFiles(input: HTMLInputElement, files: File[]) {
  Object.defineProperty(input, 'files', { value: files, configurable: true });
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

const members: HouseholdMember[] = [
  { id: 'admin-1', fullName: 'Admin', email: 'a@test.com', role: 'ADMIN' } as HouseholdMember,
  {
    id: 'viewer-1',
    fullName: 'Viewer One',
    email: 'v@test.com',
    role: 'VIEWER',
  } as HouseholdMember,
];

describe('AddKnownFaceForm', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
      value: true,
      configurable: true,
    });
    vi.clearAllMocks();
    vi.stubGlobal('URL', {
      createObjectURL: vi.fn((file: File) => `blob:${file.name}`),
      revokeObjectURL: vi.fn(),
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

  it('validates file limits (0 and max 5), supports appending/removing files, and filters VIEWER options', async () => {
    await act(async () => {
      root.render(<AddKnownFaceForm members={members} onCreated={vi.fn()} onCancel={vi.fn()} />);
    });

    const submitBtn = host.querySelector('button[type="submit"]') as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);

    // Direct submit without files hits guard error
    const form = host.querySelector('form')!;
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('Hãy chọn từ 1 đến 5 ảnh.');

    // Filters members to VIEWER only
    const select = host.querySelector('select')!;
    expect(Array.from(select.options).map((o) => o.textContent)).toEqual([
      'Chưa liên kết',
      'Viewer One · v@test.com',
    ]);

    // Upload 6 files -> capped at 5
    const fileInput = host.querySelector('input[type="file"]') as HTMLInputElement;
    const sixFiles = Array.from(
      { length: 6 },
      (_, i) => new File(['x'], `f${i}.jpg`, { type: 'image/jpeg' }),
    );
    await act(async () => {
      attachFiles(fileInput, sixFiles);
    });
    expect(host.textContent).toContain('Ảnh nhận diện (5/5)');
    expect(host.textContent).toContain('Đã chọn đủ 5 ảnh');
    expect(fileInput.disabled).toBe(true);

    // Remove one file -> 4/5
    const removeBtn = Array.from(host.querySelectorAll('button')).find(
      (b) => b.textContent === 'Bỏ ảnh',
    )!;
    await act(async () => {
      removeBtn.click();
    });
    expect(host.textContent).toContain('Ảnh nhận diện (4/5)');
    expect(fileInput.disabled).toBe(false);
  });

  it('handles MULTIPLE_FACES selection flow and registers successfully', async () => {
    const createdFace = { id: 'k1', personName: 'An', recognitionStatus: 'READY' } as KnownFace;
    const multiFaceErr = new ApiError(422, 'MULTIPLE_FACES', 'Vui lòng chọn mặt', undefined, {
      images: [
        {
          imageIndex: 0,
          code: 'MULTIPLE_FACES',
          faces: [
            { faceIndex: 0, boundingBox: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 } },
            { faceIndex: 1, boundingBox: { x: 0.5, y: 0.1, width: 0.2, height: 0.2 } },
          ],
        },
      ],
    });
    vi.mocked(registerKnownFace)
      .mockRejectedValueOnce(multiFaceErr)
      .mockResolvedValueOnce(createdFace);

    const onCreated = vi.fn();
    await act(async () => {
      root.render(<AddKnownFaceForm members={members} onCreated={onCreated} onCancel={vi.fn()} />);
    });

    const inputs = host.querySelectorAll('input:not([type="file"])');
    const nameInput = inputs[0] as HTMLInputElement;
    const relInput = inputs[1] as HTMLInputElement;
    const select = host.querySelector('select') as HTMLSelectElement;
    const fileInput = host.querySelector('input[type="file"]') as HTMLInputElement;
    const file = new File(['img'], 'an.jpg', { type: 'image/jpeg' });

    await act(async () => {
      setNativeValue(nameInput, 'An');
      setNativeValue(relInput, 'Cháu');
      setNativeValue(select, 'viewer-1');
      attachFiles(fileInput, [file]);
    });

    const form = host.querySelector('form')!;
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });

    expect(host.querySelector('[role="alert"]')?.textContent).toBe('Vui lòng chọn mặt');
    const submitBtn = host.querySelector('button[type="submit"]') as HTMLButtonElement;
    expect(submitBtn.textContent).toBe('Đăng ký với lựa chọn này');

    // Select face index 1
    const faceBtn = host.querySelectorAll('button[aria-pressed]')[1] as HTMLButtonElement;
    await act(async () => {
      faceBtn.click();
    });

    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });

    expect(registerKnownFace).toHaveBeenLastCalledWith(
      'An',
      'Cháu',
      [file],
      [1],
      expect.any(AbortSignal),
      'viewer-1',
    );
    expect(onCreated).toHaveBeenCalledWith(createdFace);
    expect(host.textContent).toContain('Ảnh nhận diện (0/5)');
  });

  it('shows busy status, handles non-Error failures, and aborts cleanly on cancel', async () => {
    let rejectFirst!: (err: unknown) => void;
    let capturedSignal!: AbortSignal;
    vi.mocked(registerKnownFace)
      .mockRejectedValueOnce('non-error-reject')
      .mockImplementationOnce((_n, _r, _f, _s, signal) => {
        capturedSignal = signal!;
        return new Promise((_, reject) => {
          rejectFirst = reject;
        });
      });

    const onCancel = vi.fn();
    await act(async () => {
      root.render(<AddKnownFaceForm onCreated={vi.fn()} onCancel={onCancel} />);
    });

    const nameInput = host.querySelector('input:not([type="file"])') as HTMLInputElement;
    const fileInput = host.querySelector('input[type="file"]') as HTMLInputElement;
    await act(async () => {
      setNativeValue(nameInput, 'Minh');
      attachFiles(fileInput, [new File(['1'], 'm.jpg', { type: 'image/jpeg' })]);
    });

    const form = host.querySelector('form')!;
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(
      'Không đăng ký được. Hãy thử lại.',
    );

    // Start second submit, verify busy status, then click Hủy to abort
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(host.querySelector('[role="status"]')?.textContent).toContain(
      'Đang phân tích ảnh và đăng ký',
    );

    const cancelBtn = Array.from(host.querySelectorAll('button')).find(
      (b) => b.textContent === 'Hủy',
    )!;
    await act(async () => {
      cancelBtn.click();
    });
    expect(capturedSignal.aborted).toBe(true);
    expect(onCancel).toHaveBeenCalledTimes(1);

    // Rejecting after abort should not surface an alert
    await act(async () => {
      rejectFirst(new Error('Aborted'));
    });
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });
});
