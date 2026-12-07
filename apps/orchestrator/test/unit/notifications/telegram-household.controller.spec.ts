import { UnauthorizedException } from '@nestjs/common';
import type { AuthenticatedRequest } from '../../../src/auth/jwt-auth.guard';
import { TelegramHouseholdController } from '../../../src/notifications/telegram/telegram-household.controller';
import { TelegramLinkController } from '../../../src/notifications/telegram/telegram-link.controller';
import type { TelegramLinkService } from '../../../src/notifications/telegram/telegram-link.service';

describe('Telegram controllers', () => {
  const links = {
    create: jest.fn(),
    createForMember: jest.fn(),
    createGroupLink: jest.fn(),
    getHouseholdGroup: jest.fn(),
    unlinkHouseholdGroup: jest.fn(),
  };

  let householdController: TelegramHouseholdController;
  let linkController: TelegramLinkController;

  const authRequest = {
    auth: { sub: 'owner-1', role: 'CAREGIVER', email: 'owner@example.test' },
  } as unknown as AuthenticatedRequest;
  const unauthRequest = {} as AuthenticatedRequest;

  beforeEach(() => {
    jest.clearAllMocks();
    householdController = new TelegramHouseholdController(links as unknown as TelegramLinkService);
    linkController = new TelegramLinkController(links as unknown as TelegramLinkService);
  });

  describe('TelegramLinkController', () => {
    it('tạo mã liên kết cá nhân cho người dùng đã đăng nhập', async () => {
      const payload = {
        linkToken: 'tok',
        deepLink: 'https://t.me/bot?start=join_tok',
        expiresAt: '2026-12-01T10:00:00.000Z',
      };
      links.create.mockResolvedValueOnce(payload);

      await expect(linkController.create(authRequest)).resolves.toEqual(payload);
      expect(links.create).toHaveBeenCalledWith('owner-1');
    });

    it('ném UnauthorizedException khi thiếu thông tin xác thực', async () => {
      await expect(linkController.create(unauthRequest)).rejects.toThrow(UnauthorizedException);
      expect(links.create).not.toHaveBeenCalled();
    });
  });

  describe('TelegramHouseholdController', () => {
    it('lấy trạng thái nhóm Telegram gia đình của hộ', async () => {
      const group = {
        linked: true,
        groupTitle: 'Gia đình',
        linkedAt: '2026-12-01T09:00:00.000Z',
        groupAlertsEnabled: true,
      };
      links.getHouseholdGroup.mockResolvedValueOnce(group);

      await expect(householdController.getGroup(authRequest)).resolves.toEqual(group);
      expect(links.getHouseholdGroup).toHaveBeenCalledWith('owner-1');
      await expect(householdController.getGroup(unauthRequest)).rejects.toThrow(
        UnauthorizedException,
      );
    });

    it('tạo deep link gắn nhóm Telegram gia đình cho chủ hộ', async () => {
      const payload = {
        linkToken: 'grp-tok',
        deepLink: 'https://t.me/bot?startgroup=grp_grp-tok&admin=invite_users',
        expiresAt: '2026-12-01T10:00:00.000Z',
      };
      links.createGroupLink.mockResolvedValueOnce(payload);

      await expect(householdController.createGroupLink(authRequest)).resolves.toEqual(payload);
      expect(links.createGroupLink).toHaveBeenCalledWith('owner-1');
      await expect(householdController.createGroupLink(unauthRequest)).rejects.toThrow(
        UnauthorizedException,
      );
    });

    it('hủy liên kết nhóm Telegram gia đình cho chủ hộ', async () => {
      links.unlinkHouseholdGroup.mockResolvedValueOnce(undefined);

      await expect(householdController.unlinkGroup(authRequest)).resolves.toBeUndefined();
      expect(links.unlinkHouseholdGroup).toHaveBeenCalledWith('owner-1');
      await expect(householdController.unlinkGroup(unauthRequest)).rejects.toThrow(
        UnauthorizedException,
      );
    });

    it('tạo mã QR liên kết Telegram cho thành viên trong hộ', async () => {
      const payload = {
        linkToken: 'mem-tok',
        deepLink: 'https://t.me/bot?start=join_mem-tok',
        expiresAt: '2026-12-01T10:00:00.000Z',
      };
      links.createForMember.mockResolvedValueOnce(payload);

      await expect(householdController.createMemberLink(authRequest, 'member-1')).resolves.toEqual(
        payload,
      );
      expect(links.createForMember).toHaveBeenCalledWith('owner-1', 'member-1');
      await expect(householdController.createMemberLink(unauthRequest, 'member-1')).rejects.toThrow(
        UnauthorizedException,
      );
    });
  });
});
