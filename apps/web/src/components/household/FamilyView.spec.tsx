// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { FamilyView } from './FamilyView';
const mocks = vi.hoisted(() => ({
  grants: vi.fn(),
  remove: vi.fn(),
  create: vi.fn(),
  createMemberTelegramLink: vi.fn(),
  saveContact: vi.fn(),
  removeContact: vi.fn(),
  reload: vi.fn(),
  run: vi.fn(),
  use: vi.fn(),
}));
vi.mock('@/hooks/useHousehold', () => ({ useHousehold: mocks.use }));
vi.mock('@/lib/household-client', () => ({
  setCameraGrants: mocks.grants,
  removeMember: mocks.remove,
  createMember: mocks.create,
  createMemberTelegramLink: mocks.createMemberTelegramLink,
  saveContact: mocks.saveContact,
  removeContact: mocks.removeContact,
}));
let root: Root, host: HTMLDivElement;
function button(label: string) {
  const match = Array.from(host.querySelectorAll('button')).find(
    (b) => b.textContent?.trim() === label,
  );
  if (!match) throw Error('Missing button ' + label);
  return match;
}
describe('FamilyView — phân quyền thành viên và liên hệ khẩn cấp', () => {
  beforeEach(() => {
    Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
      value: true,
      configurable: true,
    });
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    vi.clearAllMocks();
    mocks.run.mockImplementation(async (job) => {
      await job();
      return true;
    });
    mocks.reload.mockResolvedValue(undefined);
    mocks.use.mockReturnValue({
      loading: false,
      error: null,
      notice: null,
      busy: false,
      run: mocks.run,
      reload: mocks.reload,
      data: {
        authProvider: 'jwt',
        members: [
          {
            id: 'owner',
            fullName: 'Owner',
            email: 'owner@example.test',
            role: 'CAREGIVER',
            telegramLinked: false,
            grants: [],
          },
          {
            id: 'viewer',
            fullName: 'Resident',
            email: 'resident@example.test',
            role: 'VIEWER',
            telegramLinked: false,
            grants: [],
          },
        ],
        cameras: [{ id: 'camera', name: 'Living room' }],
        contacts: [],
      },
    });
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });
  it('lưu độc lập quyền xem trực tiếp và xem lại lịch sử, không cho phép xóa chủ hộ', async () => {
    await act(async () => root.render(<FamilyView />));
    expect(
      Array.from(host.querySelectorAll('button')).filter((b) =>
        b.textContent?.includes('Xóa khỏi hộ'),
      ),
    ).toHaveLength(1);
    await act(async () => button('Quyền camera').click());
    const form = host.querySelector('form[aria-label="Quyền camera của Resident"]')!;
    const input = form.querySelector<HTMLInputElement>('input[type=checkbox]')!;
    await act(async () => input.click());
    await act(async () =>
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })),
    );
    expect(mocks.grants).toHaveBeenCalledWith('viewer', [
      { cameraId: 'camera', canLive: true, canPlayback: false },
    ]);
  });
  it('yêu cầu xác nhận riêng trước khi xóa thành viên Viewer', async () => {
    await act(async () => root.render(<FamilyView />));
    await act(async () => button('Xóa khỏi hộ').click());
    expect(mocks.remove).not.toHaveBeenCalled();
    await act(async () => button('Hủy').click());
    expect(mocks.remove).not.toHaveBeenCalled();
  });
  it('tạo tài khoản Viewer mà không tự động cấp quyền xem các camera trong hộ', async () => {
    await act(async () => root.render(<FamilyView />));
    await act(async () => button('Thêm thành viên').click());
    expect(host.textContent).toContain('Tài khoản mới chỉ xem được những camera bạn cấp quyền.');
    expect(host.querySelector('input[name=password]')?.getAttribute('minlength')).toBe('10');
  });

  it('tạo, làm mới, poll và tự động đóng mã QR Telegram của thành viên', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-01T10:00:00.000Z'));
      const qr1 = {
        linkToken: 'tok-1',
        deepLink: 'https://t.me/bot?start=join_tok-1',
        expiresAt: '2026-12-01T10:10:00.000Z',
      };
      const qr2 = {
        linkToken: 'tok-2',
        deepLink: 'https://t.me/bot?start=join_tok-2',
        expiresAt: '2026-12-01T10:15:00.000Z',
      };
      mocks.createMemberTelegramLink.mockResolvedValueOnce(qr1).mockResolvedValueOnce(qr2);

      await act(async () => root.render(<FamilyView />));

      const qrButtons = Array.from(host.querySelectorAll('button')).filter((b) =>
        b.textContent?.includes('QR Telegram'),
      );
      await act(async () => qrButtons[0].click());

      expect(mocks.createMemberTelegramLink).toHaveBeenCalledWith('owner');
      expect(host.textContent).toContain('QR kết nối Telegram — Owner');

      await act(async () => button('Tạo mã mới').click());
      expect(mocks.createMemberTelegramLink).toHaveBeenCalledTimes(2);

      await act(async () => {
        vi.advanceTimersByTime(3000);
      });
      expect(mocks.reload).toHaveBeenCalled();

      await act(async () => button('Đóng').click());
      expect(host.textContent).not.toContain('QR kết nối Telegram — Owner');

      mocks.createMemberTelegramLink.mockResolvedValueOnce(qr1);
      await act(async () => qrButtons[0].click());
      expect(host.textContent).toContain('QR kết nối Telegram — Owner');

      mocks.use.mockReturnValue({
        loading: false,
        error: null,
        notice: null,
        busy: false,
        run: mocks.run,
        reload: mocks.reload,
        data: {
          authProvider: 'jwt',
          members: [
            {
              id: 'owner',
              fullName: 'Owner',
              email: 'owner@example.test',
              role: 'CAREGIVER',
              telegramLinked: true,
              grants: [],
            },
          ],
          cameras: [],
          contacts: [],
        },
      });
      await act(async () => root.render(<FamilyView />));
      expect(host.textContent).not.toContain('QR kết nối Telegram — Owner');
    } finally {
      vi.useRealTimers();
    }
  });

  it('gửi biểu mẫu tạo thành viên, xác nhận xóa thành viên và thêm/sửa/xóa liên hệ khẩn cấp', async () => {
    mocks.use.mockReturnValue({
      loading: false,
      error: null,
      notice: null,
      busy: false,
      run: mocks.run,
      reload: mocks.reload,
      data: {
        authProvider: 'jwt',
        members: [
          {
            id: 'owner',
            fullName: 'Owner',
            email: 'owner@example.test',
            role: 'CAREGIVER',
            telegramLinked: false,
            grants: [],
          },
          {
            id: 'viewer',
            fullName: 'Resident',
            email: 'resident@example.test',
            role: 'VIEWER',
            telegramLinked: false,
            grants: [],
          },
        ],
        cameras: [{ id: 'camera', name: 'Living room' }],
        contacts: [
          {
            id: 'ec-1',
            name: 'Bác sĩ A',
            phone: '+84901234567',
            priority: 1,
            isEnabled: true,
          },
        ],
      },
    });

    await act(async () => root.render(<FamilyView />));

    // Gửi biểu mẫu tạo thành viên
    await act(async () => button('Thêm thành viên').click());
    const memberForm = host.querySelector<HTMLFormElement>(
      'form[aria-label="Thêm thành viên gia đình"]',
    )!;
    memberForm.querySelector<HTMLInputElement>('input[name=fullName]')!.value = 'New Viewer';
    memberForm.querySelector<HTMLInputElement>('input[name=email]')!.value = 'new@example.test';
    memberForm.querySelector<HTMLInputElement>('input[name=password]')!.value = 'StrongPass123!';
    await act(async () =>
      memberForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })),
    );
    expect(mocks.create).toHaveBeenCalledWith({
      fullName: 'New Viewer',
      email: 'new@example.test',
      password: 'StrongPass123!',
    });

    // Xác nhận xóa thành viên Viewer
    await act(async () => button('Xóa khỏi hộ').click());
    await act(async () => button('Xác nhận xóa').click());
    expect(mocks.remove).toHaveBeenCalledWith('viewer');

    // Thêm liên hệ khẩn cấp
    await act(async () => button('Thêm liên hệ').click());
    const contactForm = host.querySelector<HTMLFormElement>('form[aria-label="Liên hệ khẩn cấp"]')!;
    contactForm.querySelector<HTMLInputElement>('input[name=name]')!.value = 'Con trai';
    contactForm.querySelector<HTMLInputElement>('input[name=phone]')!.value = '0909888777';
    await act(async () =>
      contactForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })),
    );
    expect(mocks.saveContact).toHaveBeenCalledWith(
      { name: 'Con trai', phone: '0909888777', priority: 1, isEnabled: true },
      undefined,
    );

    // Sửa liên hệ khẩn cấp hiện có
    await act(async () => button('Sửa').click());
    const editForm = host.querySelector<HTMLFormElement>('form[aria-label="Liên hệ khẩn cấp"]')!;
    await act(async () =>
      editForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })),
    );
    expect(mocks.saveContact).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Bác sĩ A', phone: '+84901234567' }),
      'ec-1',
    );

    // Xóa liên hệ khẩn cấp hiện có
    await act(async () => button('Xóa').click());
    await act(async () => button('Xác nhận xóa').click());
    expect(mocks.removeContact).toHaveBeenCalledWith('ec-1');
  });
});
