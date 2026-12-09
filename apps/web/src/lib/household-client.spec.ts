import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as apiClient from './api-client';
import {
  changePassword,
  createHouseholdCamera,
  createHouseholdTelegramGroupLink,
  createMember,
  createMemberTelegramLink,
  createTelegramLink,
  getAccountSettings,
  getHousehold,
  getHouseholdAiModules,
  getHouseholdTelegramGroup,
  removeContact,
  removeMember,
  saveContact,
  saveHouseholdAiModules,
  saveHouseholdSettings,
  saveNotificationPreferences,
  saveProfile,
  setCameraGrants,
  unlinkHouseholdTelegramGroup,
} from './household-client';

describe('household-client — các endpoint hộ gia đình và tài khoản', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  const contact = { name: 'Emergency contact', phone: '5550100', priority: 2, isEnabled: false };
  const preferences = { inAppAlerts: true, soundAlerts: false, telegramAlerts: false };
  const aiModules = {
    m1Face: true,
    m2aFall: false,
    m3Fire: true,
    m4Zone: false,
    m5Wellness: false,
  };

  it.each([
    ['getHousehold', getHousehold, '/household', { ownerId: 'owner-1', members: [] }],
    ['getAccountSettings', getAccountSettings, '/account', { id: 'owner-1', ...preferences }],
    ['getHouseholdAiModules', getHouseholdAiModules, '/household/ai-modules', aiModules],
    [
      'getHouseholdTelegramGroup',
      getHouseholdTelegramGroup,
      '/household/telegram/group',
      { linked: false },
    ],
  ] as const)(
    '%s chuyển tiếp đường dẫn GET và AbortSignal tùy chọn',
    async (_, get, path, response) => {
      const request = vi.spyOn(apiClient, 'apiFetch').mockResolvedValue(response);
      const { signal } = new AbortController();

      await expect(get(signal)).resolves.toBe(response);
      await expect(get()).resolves.toBe(response);

      expect(request).toHaveBeenCalledTimes(2);
      expect(request).toHaveBeenNthCalledWith(1, path, { signal });
      expect(request).toHaveBeenNthCalledWith(2, path, { signal: undefined });
    },
  );

  it.each([
    {
      name: 'createMember với mật khẩu JWT',
      invoke: () =>
        createMember({
          email: 'member@example.test',
          fullName: 'New member',
          password: 'unit-only',
        }),
      path: '/household/members',
      method: 'POST',
      body: { email: 'member@example.test', fullName: 'New member', password: 'unit-only' },
    },
    {
      name: 'createMember với danh tính Cognito',
      invoke: () =>
        createMember({
          email: 'oidc@example.test',
          fullName: 'Cognito member',
          cognitoSub: 'sub-1',
        }),
      path: '/household/members',
      method: 'POST',
      body: { email: 'oidc@example.test', fullName: 'Cognito member', cognitoSub: 'sub-1' },
    },
    {
      name: 'setCameraGrants khi có danh sách quyền',
      invoke: () =>
        setCameraGrants('member-42', [{ cameraId: 'cam-1', canLive: true, canPlayback: false }]),
      path: '/household/members/member-42/cameras',
      method: 'PUT',
      body: { grants: [{ cameraId: 'cam-1', canLive: true, canPlayback: false }] },
    },
    {
      name: 'setCameraGrants khi danh sách quyền rỗng',
      invoke: () => setCameraGrants('member-42', []),
      path: '/household/members/member-42/cameras',
      method: 'PUT',
      body: { grants: [] },
    },
    {
      name: 'saveContact khi không có ID',
      invoke: () => saveContact(contact),
      path: '/household/contacts',
      method: 'POST',
      body: contact,
    },
    {
      name: 'saveContact khi có ID',
      invoke: () => saveContact(contact, 'contact-42'),
      path: '/household/contacts/contact-42',
      method: 'PUT',
      body: contact,
    },
    {
      name: 'saveHouseholdSettings',
      invoke: () => saveHouseholdSettings({ retentionDays: 14, storageQuotaGb: 5 }),
      path: '/household/settings',
      method: 'PUT',
      body: { retentionDays: 14, storageQuotaGb: 5 },
    },
    {
      name: 'saveProfile',
      invoke: () => saveProfile({ fullName: 'Đặng An', phone: '' }),
      path: '/account/profile',
      method: 'PATCH',
      body: { fullName: 'Đặng An', phone: '' },
    },
    {
      name: 'saveNotificationPreferences',
      invoke: () => saveNotificationPreferences(preferences),
      path: '/account/preferences',
      method: 'PUT',
      body: preferences,
    },
    {
      name: 'changePassword',
      invoke: () =>
        changePassword({ currentPassword: 'old-unit-value', newPassword: 'new-unit-value' }),
      path: '/account/password',
      method: 'POST',
      body: { currentPassword: 'old-unit-value', newPassword: 'new-unit-value' },
    },
    {
      name: 'createHouseholdCamera',
      invoke: () => createHouseholdCamera('Cửa trước'),
      path: '/household/cameras',
      method: 'POST',
      body: { name: 'Cửa trước' },
    },
    {
      name: 'saveHouseholdAiModules',
      invoke: () => saveHouseholdAiModules(aiModules),
      path: '/household/ai-modules',
      method: 'PUT',
      body: aiModules,
    },
  ])(
    '$name sử dụng đúng URL, phương thức HTTP và JSON body',
    async ({ invoke, path, method, body }) => {
      const response = { id: 'server-id' };
      const request = vi.spyOn(apiClient, 'apiFetch').mockResolvedValue(response);

      await expect(invoke()).resolves.toBe(response);

      expect(request).toHaveBeenCalledOnce();
      expect(request).toHaveBeenCalledWith(path, { method, body: JSON.stringify(body) });
    },
  );

  it.each([
    ['removeMember', removeMember, 'member-42', '/household/members/member-42'],
    ['removeContact', removeContact, 'contact-42', '/household/contacts/contact-42'],
  ] as const)(
    '%s gửi yêu cầu DELETE không có body cho ID được cung cấp',
    async (_, remove, id, path) => {
      const request = vi.spyOn(apiClient, 'apiFetch').mockResolvedValue(undefined);

      await expect(remove(id)).resolves.toBeUndefined();

      expect(request).toHaveBeenCalledOnce();
      expect(request).toHaveBeenCalledWith(path, { method: 'DELETE' });
    },
  );

  it('truyền tiếp lỗi cập nhật tài khoản bị từ chối về cho bên gọi', async () => {
    const failure = new Error('Permission denied');
    const request = vi.spyOn(apiClient, 'apiFetch').mockRejectedValue(failure);

    await expect(saveNotificationPreferences(preferences)).rejects.toBe(failure);

    expect(request).toHaveBeenCalledOnce();
  });
});

describe('household-client — các endpoint Telegram', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('gọi các endpoint liên kết Telegram cá nhân và nhóm với đúng phương thức HTTP', async () => {
    const payload = {
      linkToken: 'tok-1',
      deepLink: 'https://t.me/bot?start=join_tok-1',
      expiresAt: '2026-12-01T10:10:00.000Z',
    };
    const groupState = {
      linked: true,
      groupTitle: 'Camera Gia Đình',
      linkedAt: '2026-12-01T09:00:00.000Z',
      groupAlertsEnabled: true,
    };
    const spy = vi
      .spyOn(apiClient, 'apiFetch')
      .mockResolvedValueOnce(payload)
      .mockResolvedValueOnce(groupState)
      .mockResolvedValueOnce(payload)
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(payload);

    await expect(createTelegramLink()).resolves.toEqual(payload);
    expect(spy).toHaveBeenNthCalledWith(1, '/auth/telegram/link', { method: 'POST' });

    const abort = new AbortController();
    await expect(getHouseholdTelegramGroup(abort.signal)).resolves.toEqual(groupState);
    expect(spy).toHaveBeenNthCalledWith(2, '/household/telegram/group', {
      signal: abort.signal,
    });

    await expect(createHouseholdTelegramGroupLink()).resolves.toEqual(payload);
    expect(spy).toHaveBeenNthCalledWith(3, '/household/telegram/group-link', { method: 'POST' });

    await expect(unlinkHouseholdTelegramGroup()).resolves.toBeUndefined();
    expect(spy).toHaveBeenNthCalledWith(4, '/household/telegram/group-link', {
      method: 'DELETE',
    });

    await expect(createMemberTelegramLink('member-42')).resolves.toEqual(payload);
    expect(spy).toHaveBeenNthCalledWith(5, '/household/telegram/members/member-42/link', {
      method: 'POST',
    });
  });
});
