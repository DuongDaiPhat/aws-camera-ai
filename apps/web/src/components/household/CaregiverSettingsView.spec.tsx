// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AccountSettings,
  HouseholdTelegramGroup,
  TelegramLinkPayload,
} from '@/lib/household-client';
import { CaregiverSettingsView } from './CaregiverSettingsView';

const mocks = vi.hoisted(() => ({
  getAccountSettings: vi.fn(),
  saveProfile: vi.fn(),
  changePassword: vi.fn(),
  saveNotificationPreferences: vi.fn(),
  saveHouseholdSettings: vi.fn(),
  createTelegramLink: vi.fn(),
  getHouseholdTelegramGroup: vi.fn(),
  createHouseholdTelegramGroupLink: vi.fn(),
  unlinkHouseholdTelegramGroup: vi.fn(),
  useHousehold: vi.fn(),
}));

vi.mock('@/lib/household-client', () => ({
  getAccountSettings: mocks.getAccountSettings,
  saveProfile: mocks.saveProfile,
  changePassword: mocks.changePassword,
  saveNotificationPreferences: mocks.saveNotificationPreferences,
  saveHouseholdSettings: mocks.saveHouseholdSettings,
  createTelegramLink: mocks.createTelegramLink,
  getHouseholdTelegramGroup: mocks.getHouseholdTelegramGroup,
  createHouseholdTelegramGroupLink: mocks.createHouseholdTelegramGroupLink,
  unlinkHouseholdTelegramGroup: mocks.unlinkHouseholdTelegramGroup,
}));

vi.mock('@/hooks/useHousehold', () => ({
  useHousehold: mocks.useHousehold,
}));

vi.mock('@/components/settings/AlertDeliverySettings', () => ({
  AlertDeliverySettings: () => <div data-testid="alert-delivery" />,
}));

vi.mock('./AiModulesSettings', () => ({
  AiModulesSettings: () => <div data-testid="ai-modules" />,
}));

vi.mock('@/components/settings/EscalationRulesSection', () => ({
  EscalationRulesSection: () => <div data-testid="escalation-rules" />,
}));

function makeAccount(overrides: Partial<AccountSettings> = {}): AccountSettings {
  return {
    id: 'owner-1',
    email: 'owner@example.test',
    fullName: 'Chủ Hộ',
    phone: '0901234567',
    role: 'CAREGIVER',
    authProvider: 'jwt',
    telegramLinked: false,
    inAppAlerts: true,
    soundAlerts: true,
    telegramAlerts: true,
    ...overrides,
  };
}

function makeGroup(overrides: Partial<HouseholdTelegramGroup> = {}): HouseholdTelegramGroup {
  return {
    linked: false,
    groupTitle: null,
    linkedAt: null,
    groupAlertsEnabled: true,
    ...overrides,
  };
}

function makePayload(token = 'tok-1', prefix: 'join_' | 'grp_' = 'join_'): TelegramLinkPayload {
  const param = prefix === 'grp_' ? `startgroup=grp_${token}` : `start=join_${token}`;
  return {
    linkToken: token,
    deepLink: `https://t.me/CameraAiBot?${param}`,
    expiresAt: '2026-12-01T10:10:00.000Z',
  };
}

describe('CaregiverSettingsView — các luồng Telegram', () => {
  let host: HTMLDivElement;
  let root: Root;

  function findButton(label: string): HTMLButtonElement {
    const match = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes(label),
    );
    if (!match) throw new Error(`Missing button: ${label}`);
    return match;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-01T10:00:00.000Z'));
    Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
      value: true,
      configurable: true,
    });
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    vi.clearAllMocks();
    mocks.useHousehold.mockReturnValue({
      loading: false,
      error: '',
      notice: '',
      busy: false,
      run: vi.fn(async (work: () => Promise<void>) => {
        await work();
        return true;
      }),
      reload: vi.fn(),
      data: {
        authProvider: 'jwt',
        members: [],
        cameras: [{ id: 'cam-1', name: 'Cửa chính', recordingEnabled: true }],
        contacts: [],
        settings: { retentionDays: 7, storageQuotaGb: 10 },
        storage: { alertMediaBytes: '0' },
      },
    });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.useRealTimers();
  });

  it('tạo, làm mới, poll, kiểm tra trạng thái và đóng mã QR Telegram cá nhân', async () => {
    mocks.getAccountSettings.mockResolvedValueOnce(makeAccount({ telegramLinked: false }));
    mocks.getHouseholdTelegramGroup.mockResolvedValueOnce(makeGroup());

    await act(async () => root.render(<CaregiverSettingsView />));
    expect(host.textContent).toContain('Chưa liên kết Telegram.');

    mocks.createTelegramLink
      .mockResolvedValueOnce(makePayload('p1', 'join_'))
      .mockResolvedValueOnce(makePayload('p2', 'join_'));

    await act(async () => findButton('Tạo mã QR liên kết').click());
    expect(mocks.createTelegramLink).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain('Quét QR để liên kết Telegram cá nhân');

    await act(async () => findButton('Tạo mã mới').click());
    expect(mocks.createTelegramLink).toHaveBeenCalledTimes(2);

    // Poll khi bảng QR cá nhân đang mở -> khi telegramLinked thành true thì tự đóng
    mocks.getAccountSettings.mockResolvedValueOnce(makeAccount({ telegramLinked: true }));
    await act(async () => {
      vi.advanceTimersByTime(3000);
    });
    expect(mocks.getAccountSettings).toHaveBeenCalledTimes(2);
    expect(host.textContent).toContain('Đã liên kết Telegram thành công.');
    expect(host.textContent).not.toContain('Quét QR để liên kết Telegram cá nhân');

    // Mở lại và đóng thủ công, đồng thời kiểm tra nút "Kiểm tra trạng thái"
    mocks.createTelegramLink.mockResolvedValueOnce(makePayload('p3', 'join_'));
    await act(async () => findButton('Tạo mã QR liên kết').click());
    await act(async () => findButton('Đóng').click());
    expect(host.textContent).not.toContain('Quét QR để liên kết Telegram cá nhân');

    mocks.getAccountSettings.mockResolvedValueOnce(makeAccount({ telegramLinked: true }));
    mocks.getHouseholdTelegramGroup.mockResolvedValueOnce(
      makeGroup({ linked: true, groupTitle: 'Gia Đình A' }),
    );
    await act(async () => findButton('Kiểm tra trạng thái').click());
    expect(host.textContent).toContain('Đã kiểm tra trạng thái Telegram.');
    expect(host.textContent).toContain('Đã gắn nhóm: Gia Đình A');
  });

  it('tạo, làm mới, poll và hủy gắn nhóm Telegram gia đình', async () => {
    mocks.getAccountSettings.mockResolvedValueOnce(makeAccount());
    mocks.getHouseholdTelegramGroup.mockRejectedValueOnce(new Error('not ready'));

    await act(async () => root.render(<CaregiverSettingsView />));
    expect(host.textContent).toContain('Chưa gắn nhóm Telegram gia đình.');

    mocks.createHouseholdTelegramGroupLink
      .mockResolvedValueOnce(makePayload('g1', 'grp_'))
      .mockResolvedValueOnce(makePayload('g2', 'grp_'));

    await act(async () => findButton('Gắn nhóm gia đình').click());
    expect(host.textContent).toContain('Gắn nhóm Telegram gia đình (làm 1 lần)');

    await act(async () => findButton('Tạo mã mới').click());
    expect(mocks.createHouseholdTelegramGroupLink).toHaveBeenCalledTimes(2);

    // Poll cho đến khi trạng thái gắn nhóm thành true
    mocks.getHouseholdTelegramGroup.mockResolvedValueOnce(
      makeGroup({ linked: true, groupTitle: 'Nhà An Toàn' }),
    );
    await act(async () => {
      vi.advanceTimersByTime(3000);
    });
    expect(host.textContent).toContain('Đã gắn nhóm Telegram gia đình thành công.');
    expect(host.textContent).toContain('Đã gắn nhóm: Nhà An Toàn');
    expect(host.textContent).toContain('Đổi nhóm gia đình');

    // Mở lại mã QR nhóm và đóng thủ công
    mocks.createHouseholdTelegramGroupLink.mockResolvedValueOnce(makePayload('g3', 'grp_'));
    await act(async () => findButton('Đổi nhóm gia đình').click());
    await act(async () => findButton('Đóng').click());
    expect(host.textContent).not.toContain('Gắn nhóm Telegram gia đình (làm 1 lần)');

    // Hủy gắn nhóm Telegram gia đình
    mocks.unlinkHouseholdTelegramGroup.mockResolvedValueOnce(undefined);
    await act(async () => findButton('Hủy gắn nhóm').click());
    expect(mocks.unlinkHouseholdTelegramGroup).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain('Đã hủy liên kết nhóm Telegram gia đình.');
    expect(host.textContent).toContain('Chưa gắn nhóm Telegram gia đình.');
  });

  it('cập nhật hồ sơ, đổi mật khẩu, bật tắt cảnh báo và cấu hình lưu trữ hộ gia đình', async () => {
    mocks.getAccountSettings.mockResolvedValueOnce(makeAccount({ telegramLinked: true }));
    mocks.getHouseholdTelegramGroup.mockResolvedValueOnce(makeGroup({ linked: false }));
    // Cảnh báo vượt dung lượng (> 10 GB)
    const bigBytes = String(15 * 1024 ** 3);
    const reload = vi.fn();
    mocks.useHousehold.mockReturnValue({
      loading: false,
      error: '',
      notice: '',
      busy: false,
      run: vi.fn(async (work: () => Promise<void>) => {
        await work();
        return true;
      }),
      reload,
      data: {
        authProvider: 'jwt',
        members: [],
        cameras: [
          { id: 'cam-1', name: 'Cửa chính', recordingEnabled: true },
          { id: 'cam-2', name: 'Sân', recordingEnabled: false },
        ],
        contacts: [],
        settings: { retentionDays: 14, storageQuotaGb: 10 },
        storage: { alertMediaBytes: bigBytes },
      },
    });

    await act(async () => root.render(<CaregiverSettingsView />));
    expect(host.textContent).toContain('Dung lượng media cảnh báo đã vượt ngưỡng theo dõi.');

    // Lưu hồ sơ
    mocks.saveProfile.mockResolvedValueOnce(
      makeAccount({ fullName: 'Chủ Hộ Mới', phone: '0909999888' }),
    );
    const profileForm = host.querySelector('form[aria-label="Hồ sơ chủ hộ"]') as HTMLFormElement;
    (profileForm.querySelector('input[name="fullName"]') as HTMLInputElement).value = 'Chủ Hộ Mới';
    await act(async () => {
      profileForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(mocks.saveProfile).toHaveBeenCalled();
    expect(host.textContent).toContain('Đã lưu hồ sơ.');

    // Đổi mật khẩu: lỗi trước rồi thành công
    mocks.changePassword.mockRejectedValueOnce(new Error('Mật khẩu cũ sai'));
    const passForm = host.querySelector('form[aria-label="Đổi mật khẩu"]') as HTMLFormElement;
    await act(async () => {
      passForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(host.textContent).toContain('Mật khẩu cũ sai');

    mocks.changePassword.mockResolvedValueOnce(undefined);
    await act(async () => {
      passForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(host.textContent).toContain('Đã đổi mật khẩu');

    // Bật/tắt ô chọn tùy chọn cảnh báo
    mocks.saveNotificationPreferences.mockResolvedValueOnce(undefined);
    const firstCheckbox = host.querySelector('input[type="checkbox"]') as HTMLInputElement;
    await act(async () => {
      firstCheckbox.click();
    });
    expect(mocks.saveNotificationPreferences).toHaveBeenCalled();
    expect(host.textContent).toContain('Đã lưu tùy chọn cảnh báo.');

    // Lưu cấu hình lưu trữ hộ gia đình với syncFailures = [] và syncFailures = ['cam-2']
    const storageForm = Array.from(host.querySelectorAll('form')).find((f) =>
      f.textContent?.includes('Lưu cấu hình lưu trữ'),
    ) as HTMLFormElement;
    mocks.saveHouseholdSettings.mockResolvedValueOnce({ syncFailures: [] });
    await act(async () => {
      storageForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(host.textContent).toContain(
      'Đã lưu và gửi cấu hình thời gian lưu tới các camera trong hộ.',
    );

    mocks.saveHouseholdSettings.mockResolvedValueOnce({ syncFailures: ['cam-2'] });
    await act(async () => {
      storageForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(host.textContent).toContain('1 camera chưa áp dụng được cấu hình');

    // Kiểm tra trạng thái tải/lỗi khi dữ liệu hộ gia đình là null
    mocks.useHousehold.mockReturnValue({
      loading: false,
      error: 'Không tải được cấu hình hộ',
      notice: '',
      busy: false,
      run: vi.fn(),
      reload: vi.fn(),
      data: null,
    });
    mocks.getAccountSettings.mockResolvedValueOnce(makeAccount({ telegramLinked: true }));
    mocks.getHouseholdTelegramGroup.mockResolvedValueOnce(makeGroup());
    await act(async () => root.render(<CaregiverSettingsView />));
    expect(host.textContent).toContain('Không tải được cấu hình hộ');
  });
});
