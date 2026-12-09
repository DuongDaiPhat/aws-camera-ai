// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HouseholdAiModulesSettings } from '@/lib/household-client';
import { AiModulesSettings } from './AiModulesSettings';

const mocks = vi.hoisted(() => ({
  getHouseholdAiModules: vi.fn(),
  saveHouseholdAiModules: vi.fn(),
}));

vi.mock('@/lib/household-client', () => ({
  getHouseholdAiModules: mocks.getHouseholdAiModules,
  saveHouseholdAiModules: mocks.saveHouseholdAiModules,
}));

function makeSettings(
  overrides: Partial<HouseholdAiModulesSettings> = {},
): HouseholdAiModulesSettings {
  return {
    m1Face: true,
    m2aFall: true,
    m3Fire: false,
    m4Zone: true,
    m5Wellness: false,
    availability: {
      m1Face: true,
      m2aFall: true,
      m3Fire: true,
      m4Zone: false,
      m5Wellness: true,
    },
    updatedAt: '2026-11-25T10:00:00.000Z',
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
    value: true,
    configurable: true,
  });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  vi.clearAllMocks();
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe('AiModulesSettings', () => {
  it('hiển thị trạng thái đang tải rồi render đủ 5 module kèm trạng thái và huy hiệu khả dụng từ máy chủ', async () => {
    const req = deferred<HouseholdAiModulesSettings>();
    mocks.getHouseholdAiModules.mockReturnValueOnce(req.promise);

    await act(async () => root.render(<AiModulesSettings />));
    expect(host.textContent).toContain('Đang tải cấu hình các module AI…');

    await act(async () => {
      req.resolve(makeSettings());
      await req.promise;
    });

    for (const key of ['m1Face', 'm2aFall', 'm3Fire', 'm4Zone', 'm5Wellness']) {
      expect(host.querySelector(`input[name="${key}"][role="switch"]`)).not.toBeNull();
    }
    expect(host.textContent).toContain('Nhận diện khuôn mặt');
    expect(host.textContent).toContain('Phát hiện té ngã');
    expect(host.textContent).toContain('Phát hiện cháy & khói');
    expect(host.textContent).toContain('Giám sát vùng cấm');
    expect(host.textContent).toContain('Kiểm tra an sinh định kỳ');
    expect(host.textContent).toContain('Đang bật');
    expect(host.textContent).toContain('Đang tắt');
    expect(host.textContent).toContain('Máy chủ chưa bật');

    const submit = host.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    expect(submit.disabled).toBe(true);
  });

  it('hiển thị lỗi tải khi lấy cấu hình module AI thất bại', async () => {
    mocks.getHouseholdAiModules.mockRejectedValueOnce(
      new Error('Không có quyền truy cập module AI.'),
    );

    await act(async () => root.render(<AiModulesSettings />));
    expect(host.querySelector('[role="alert"]')?.textContent).toContain(
      'Không có quyền truy cập module AI.',
    );
  });

  it('bật/tắt các module và lưu cấu hình đã cập nhật', async () => {
    const initial = makeSettings();
    const updated = makeSettings({ m3Fire: true, m5Wellness: true });
    mocks.getHouseholdAiModules.mockResolvedValueOnce(initial);
    mocks.saveHouseholdAiModules.mockResolvedValueOnce(updated);

    await act(async () => root.render(<AiModulesSettings />));

    const fireCheckbox = host.querySelector<HTMLInputElement>('input[name="m3Fire"]')!;
    const wellnessCheckbox = host.querySelector<HTMLInputElement>('input[name="m5Wellness"]')!;
    const submit = host.querySelector<HTMLButtonElement>('button[type="submit"]')!;

    await act(async () => {
      fireCheckbox.click();
      wellnessCheckbox.click();
    });
    expect(submit.disabled).toBe(false);

    await act(async () => {
      fireCheckbox.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });

    expect(mocks.saveHouseholdAiModules).toHaveBeenCalledWith({
      m1Face: true,
      m2aFall: true,
      m3Fire: true,
      m4Zone: true,
      m5Wellness: true,
    });
    expect(host.querySelector('[role="status"]')?.textContent).toContain(
      'Đã lưu cấu hình các module AI cho hộ gia đình.',
    );
    expect(submit.disabled).toBe(true);
  });

  it('hiển thị lỗi khi lưu mà không làm mất các thay đổi nháp', async () => {
    mocks.getHouseholdAiModules.mockResolvedValueOnce(makeSettings());
    mocks.saveHouseholdAiModules.mockRejectedValueOnce(new Error('Caregiver only'));

    await act(async () => root.render(<AiModulesSettings />));

    const m1Checkbox = host.querySelector<HTMLInputElement>('input[name="m1Face"]')!;
    await act(async () => {
      m1Checkbox.click();
    });
    expect(m1Checkbox.checked).toBe(false);

    await act(async () => {
      m1Checkbox.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });

    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Caregiver only');
    expect(m1Checkbox.checked).toBe(false);
  });
});

it('khóa chỉnh sửa khi đang lưu và khôi phục trạng thái bật/tắt đã lưu trên máy chủ sau khi mount lại', async () => {
  const updated = makeSettings({ m1Face: false, m3Fire: true });
  const save = deferred<HouseholdAiModulesSettings>();
  mocks.getHouseholdAiModules.mockResolvedValueOnce(makeSettings()).mockResolvedValueOnce(updated);
  mocks.saveHouseholdAiModules.mockReturnValueOnce(save.promise);
  await act(async () => root.render(<AiModulesSettings />));
  const checkbox = (name: string) => host.querySelector<HTMLInputElement>(`[name="${name}"]`)!;
  const submit = () => host.querySelector<HTMLButtonElement>('button[type="submit"]')!;

  await act(async () => checkbox('m1Face').click());
  await act(async () => checkbox('m1Face').click());
  expect(submit().disabled).toBe(true);
  await act(async () => checkbox('m1Face').click());
  await act(async () => checkbox('m3Fire').click());
  await act(async () => submit().click());
  expect(mocks.saveHouseholdAiModules).toHaveBeenCalledWith({
    m1Face: false,
    m2aFall: true,
    m3Fire: true,
    m4Zone: true,
    m5Wellness: false,
  });
  expect(submit().disabled).toBe(true);
  expect(submit().textContent).toBe('Đang lưu…');
  expect([...host.querySelectorAll('input')].every((input) => input.disabled)).toBe(true);
  expect(host.querySelector('[role="status"]')).toBeNull();
  await act(async () => save.resolve(updated));
  expect(host.querySelector('[role="status"]')?.textContent).toContain('Đã lưu cấu hình');

  await act(async () => root.render(null));
  await act(async () => root.render(<AiModulesSettings />));
  expect(mocks.getHouseholdAiModules).toHaveBeenCalledTimes(2);
  expect(checkbox('m1Face').checked).toBe(false);
  expect(checkbox('m3Fire').checked).toBe(true);
  expect(submit().disabled).toBe(true);
  expect(host.querySelector('[role="status"]')).toBeNull();
});

it('hủy yêu cầu đọc cấu hình đang chờ khi view bị gỡ bỏ', async () => {
  const request = deferred<HouseholdAiModulesSettings>();
  mocks.getHouseholdAiModules.mockReturnValueOnce(request.promise);
  await act(async () => root.render(<AiModulesSettings />));
  const signal: AbortSignal = mocks.getHouseholdAiModules.mock.calls[0][0];
  expect(signal.aborted).toBe(false);
  await act(async () => root.render(null));
  expect(signal.aborted).toBe(true);
  await act(async () => request.reject(new DOMException('Aborted', 'AbortError')));
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

it('hiển thị thông báo dự phòng an toàn cho các lỗi API không phải Error khi đọc và lưu', async () => {
  mocks.getHouseholdAiModules.mockRejectedValueOnce(null).mockResolvedValueOnce(makeSettings());
  mocks.saveHouseholdAiModules.mockRejectedValueOnce(null);
  await act(async () => root.render(<AiModulesSettings />));
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(
    'Không tải được cấu hình module AI.',
  );
  expect(host.querySelector('form')).toBeNull();
  await act(async () => root.render(null));
  await act(async () => root.render(<AiModulesSettings />));
  const checkbox = host.querySelector<HTMLInputElement>('[name="m1Face"]')!;
  await act(async () => checkbox.click());
  await act(async () => host.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(
    'Không thể lưu cấu hình module AI.',
  );
  expect(host.querySelector('[role="status"]')).toBeNull();
  expect(checkbox.checked).toBe(false);
});
