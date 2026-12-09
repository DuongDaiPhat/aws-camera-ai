// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHouseholdCamera } from '@/lib/household-client';
import { AddCameraButton } from './AddCameraButton';

vi.mock('@/lib/household-client', () => ({
  createHouseholdCamera: vi.fn(),
}));

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('AddCameraButton', () => {
  let host: HTMLDivElement;
  let root: Root;
  let showModalSpy: ReturnType<typeof vi.fn>;
  let closeSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    showModalSpy = vi.fn();
    closeSpy = vi.fn();
    HTMLDialogElement.prototype.showModal = showModalSpy;
    HTMLDialogElement.prototype.close = closeSpy;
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

  it('mở hộp thoại, đóng qua nút Hủy hoặc sự kiện cancel và gửi thành công', async () => {
    const onCreated = vi.fn();
    vi.mocked(createHouseholdCamera).mockResolvedValueOnce({ id: 'new-cam-1' } as never);

    await act(async () => {
      root.render(<AddCameraButton onCreated={onCreated} />);
    });

    const trigger = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Thêm camera'),
    ) as HTMLButtonElement;
    await act(async () => {
      trigger.click();
    });
    expect(showModalSpy).toHaveBeenCalled();

    // Nút Hủy đóng hộp thoại
    const cancelBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Hủy'),
    ) as HTMLButtonElement;
    await act(async () => {
      cancelBtn.click();
    });
    expect(closeSpy).toHaveBeenCalled();

    // Mở lại, gửi sự kiện cancel khi đang rảnh -> đóng mà không gọi preventDefault
    await act(async () => {
      trigger.click();
    });
    const dialog = host.querySelector('dialog') as HTMLDialogElement;
    const idleCancel = new Event('cancel', { cancelable: true });
    await act(async () => {
      dialog.dispatchEvent(idleCancel);
    });
    expect(idleCancel.defaultPrevented).toBe(false);

    // Mở lại và gửi tên camera
    await act(async () => {
      trigger.click();
    });
    const nameInput = host.querySelector('input[name="name"]') as HTMLInputElement;
    const form = host.querySelector('form') as HTMLFormElement;
    await act(async () => {
      setInputValue(nameInput, 'Cổng chính');
    });
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });

    expect(createHouseholdCamera).toHaveBeenCalledWith('Cổng chính');
    expect(onCreated).toHaveBeenCalledWith('new-cam-1');
  });

  it('chặn đóng khi đang gửi và hiển thị thông báo Error cùng thông báo lỗi dự phòng', async () => {
    let rejectCreate!: (err: unknown) => void;
    vi.mocked(createHouseholdCamera).mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectCreate = reject;
        }),
    );

    await act(async () => {
      root.render(<AddCameraButton onCreated={vi.fn()} />);
    });

    const trigger = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Thêm camera'),
    ) as HTMLButtonElement;
    await act(async () => {
      trigger.click();
    });

    const nameInput = host.querySelector('input[name="name"]') as HTMLInputElement;
    const form = host.querySelector('form') as HTMLFormElement;
    const dialog = host.querySelector('dialog') as HTMLDialogElement;

    await act(async () => {
      setInputValue(nameInput, 'Phòng ngủ');
    });
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });

    // Chặn sự kiện cancel của dialog khi yêu cầu đang được gửi
    const busyCancel = new Event('cancel', { cancelable: true });
    await act(async () => {
      dialog.dispatchEvent(busyCancel);
    });
    expect(busyCancel.defaultPrevented).toBe(true);
    expect(host.textContent).toContain('Đang tạo…');

    await act(async () => {
      rejectCreate(new Error('Camera quota exceeded'));
    });
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('Camera quota exceeded');

    vi.mocked(createHouseholdCamera).mockRejectedValueOnce('raw');
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('Không tạo được camera.');
  });
});
