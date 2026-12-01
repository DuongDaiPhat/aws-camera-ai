import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as apiClient from './api-client';
import {
  createHouseholdTelegramGroupLink,
  createMemberTelegramLink,
  createTelegramLink,
  getHouseholdTelegramGroup,
  unlinkHouseholdTelegramGroup,
} from './household-client';

describe('household-client Telegram endpoints', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('calls personal and group Telegram link endpoints with expected methods', async () => {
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
