import { ForbiddenException, HttpException, HttpStatus, NotFoundException } from '@nestjs/common';
import type { PoolClient } from 'pg';
import type { DatabaseService } from '../../../src/database/database.service';
import { TelegramLinkRepository } from '../../../src/notifications/telegram/telegram-link.repository';

describe('TelegramLinkRepository', () => {
  let repository: TelegramLinkRepository;
  let mockClient: { query: jest.Mock };
  let mockDb: {
    query: jest.Mock;
    transaction: jest.Mock;
  };

  beforeEach(() => {
    mockClient = {
      query: jest.fn(),
    };
    mockDb = {
      query: jest.fn(),
      transaction: jest.fn(async (work: (client: PoolClient) => Promise<unknown>) =>
        work(mockClient as unknown as PoolClient),
      ),
    };
    repository = new TelegramLinkRepository(mockDb as unknown as DatabaseService);
  });

  describe('create', () => {
    it('tạo yêu cầu liên kết cá nhân thành công', async () => {
      const expiresAt = new Date('2026-12-01T10:10:00.000Z');
      mockClient.query
        .mockResolvedValueOnce({ rows: [{ id: 'user-1' }] })
        .mockResolvedValueOnce({ rows: [{ too_soon: false }] })
        .mockResolvedValueOnce({ rowCount: 0 })
        .mockResolvedValueOnce({ rows: [{ expires_at: expiresAt }] });

      await expect(repository.create('user-1', 'hash-1')).resolves.toEqual(expiresAt);
    });

    it('báo lỗi khi tài khoản không tồn tại hoặc ngừng hoạt động', async () => {
      mockClient.query.mockResolvedValueOnce({ rows: [] });

      await expect(repository.create('missing-user', 'hash-1')).rejects.toThrow(
        'Không tìm thấy tài khoản đang hoạt động.',
      );
    });

    it('giới hạn tần suất khi tạo mã liên kết cá nhân quá nhanh', async () => {
      mockClient.query
        .mockResolvedValueOnce({ rows: [{ id: 'user-1' }] })
        .mockResolvedValueOnce({ rows: [{ too_soon: true }] });

      await expect(repository.create('user-1', 'hash-1')).rejects.toThrow(
        new HttpException(
          'Vui lòng chờ một phút trước khi tạo mã mới.',
          HttpStatus.TOO_MANY_REQUESTS,
        ),
      );
    });
  });

  describe('createForMember', () => {
    it('chỉ cho phép ADMIN hoặc CAREGIVER tạo mã cho thành viên cùng hộ', async () => {
      mockClient.query.mockResolvedValueOnce({ rows: [{ role: 'VIEWER' }] });
      await expect(repository.createForMember('viewer-1', 'member-1', 'hash')).rejects.toThrow(
        ForbiddenException,
      );

      mockClient.query.mockResolvedValueOnce({ rows: [] });
      await expect(repository.createForMember('missing-1', 'member-1', 'hash')).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('ném NotFoundException nếu thành viên không thuộc hộ gia đình', async () => {
      mockClient.query
        .mockResolvedValueOnce({ rows: [{ role: 'CAREGIVER' }] })
        .mockResolvedValueOnce({ rows: [] });

      await expect(repository.createForMember('owner-1', 'stranger-1', 'hash')).rejects.toThrow(
        NotFoundException,
      );
    });

    it('tạo mã liên kết cho thành viên hợp lệ', async () => {
      const expiresAt = new Date('2026-12-01T10:15:00.000Z');
      mockClient.query
        .mockResolvedValueOnce({ rows: [{ role: 'CAREGIVER' }] })
        .mockResolvedValueOnce({ rows: [{ id: 'member-1' }] })
        .mockResolvedValueOnce({ rows: [{ id: 'member-1' }] })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rowCount: 0 })
        .mockResolvedValueOnce({ rows: [{ expires_at: expiresAt }] });

      await expect(repository.createForMember('owner-1', 'member-1', 'hash-m')).resolves.toEqual(
        expiresAt,
      );
    });
  });

  describe('createGroupLink, getHouseholdGroup, unlinkHouseholdGroup', () => {
    it('tạo link gắn nhóm gia đình và kiểm tra quyền/rate-limit', async () => {
      const expiresAt = new Date('2026-12-01T10:20:00.000Z');
      mockClient.query
        .mockResolvedValueOnce({ rows: [{ role: 'CAREGIVER', household_owner_id: 'owner-1' }] })
        .mockResolvedValueOnce({ rows: [{ too_soon: false }] })
        .mockResolvedValueOnce({ rowCount: 1 })
        .mockResolvedValueOnce({ rows: [{ expires_at: expiresAt }] });

      await expect(repository.createGroupLink('owner-1', 'grp-hash')).resolves.toEqual(expiresAt);

      mockClient.query.mockResolvedValueOnce({
        rows: [{ role: 'VIEWER', household_owner_id: 'owner-1' }],
      });
      await expect(repository.createGroupLink('viewer-1', 'grp-hash')).rejects.toThrow(
        ForbiddenException,
      );

      mockClient.query
        .mockResolvedValueOnce({ rows: [{ role: 'ADMIN', household_owner_id: 'owner-1' }] })
        .mockResolvedValueOnce({ rows: [{ too_soon: true }] });
      await expect(repository.createGroupLink('admin-1', 'grp-hash')).rejects.toThrow(
        HttpException,
      );
    });

    it('trả về thông tin nhóm Telegram gia đình hoặc giá trị mặc định khi chưa gắn', async () => {
      const linkedAt = new Date('2026-11-30T12:00:00.000Z');
      mockDb.query.mockResolvedValueOnce({
        rows: [
          {
            telegram_group_chat_id: '-10012345',
            telegram_group_title: 'Nhà Mình',
            telegram_group_linked_at: linkedAt,
            telegram_group_alerts_enabled: false,
          },
        ],
      });

      await expect(repository.getHouseholdGroup('owner-1')).resolves.toEqual({
        linked: true,
        groupTitle: 'Nhà Mình',
        linkedAt: linkedAt.toISOString(),
        groupAlertsEnabled: false,
      });

      mockDb.query.mockResolvedValueOnce({ rows: [] });
      await expect(repository.getHouseholdGroup('owner-1')).resolves.toEqual({
        linked: false,
        groupTitle: null,
        linkedAt: null,
        groupAlertsEnabled: true,
      });
    });

    it('hủy liên kết nhóm Telegram gia đình cho chủ hộ và chặn Viewer', async () => {
      mockClient.query
        .mockResolvedValueOnce({ rows: [{ role: 'CAREGIVER', household_owner_id: 'owner-1' }] })
        .mockResolvedValueOnce({ rowCount: 1 });

      await expect(repository.unlinkHouseholdGroup('owner-1')).resolves.toBeUndefined();
      expect(mockClient.query).toHaveBeenNthCalledWith(
        2,
        expect.stringContaining('SET telegram_group_chat_id = NULL'),
        ['owner-1'],
      );

      mockClient.query.mockResolvedValueOnce({
        rows: [{ role: 'VIEWER', household_owner_id: 'owner-1' }],
      });
      await expect(repository.unlinkHouseholdGroup('viewer-1')).rejects.toThrow(ForbiddenException);
    });
  });

  describe('consume & consumeDetailed', () => {
    it('trả về linked=false khi không tìm thấy hoặc đã hết hạn', async () => {
      mockClient.query.mockResolvedValueOnce({ rows: [] });
      await expect(repository.consume('missing-hash', 'tg-1', 'tg-1')).resolves.toBe(false);

      mockClient.query.mockResolvedValueOnce({
        rows: [{ id: 'req-1', user_id: 'user-1', consumed_at: null, valid: false }],
      });
      await expect(repository.consumeDetailed('expired-hash', 'tg-1', 'tg-1')).resolves.toEqual({
        linked: false,
        householdGroupChatId: null,
        householdGroupTitle: null,
      });
    });

    it('xử lý replay idempotent khi mã đã tiêu thụ trước đó', async () => {
      mockClient.query
        .mockResolvedValueOnce({
          rows: [{ id: 'req-1', user_id: 'user-1', consumed_at: new Date(), valid: true }],
        })
        .mockResolvedValueOnce({ rows: [{ id: 'user-1' }] })
        .mockResolvedValueOnce({
          rows: [{ telegram_group_chat_id: '-100555', telegram_group_title: 'Gia Đình' }],
        });

      await expect(repository.consumeDetailed('replay-hash', 'tg-1', 'tg-1')).resolves.toEqual({
        linked: true,
        householdGroupChatId: '-100555',
        householdGroupTitle: 'Gia Đình',
      });

      mockClient.query
        .mockResolvedValueOnce({
          rows: [{ id: 'req-1', user_id: 'user-1', consumed_at: new Date(), valid: true }],
        })
        .mockResolvedValueOnce({ rows: [] });

      await expect(repository.consumeDetailed('replay-other', 'tg-2', 'tg-2')).resolves.toEqual({
        linked: false,
        householdGroupChatId: null,
        householdGroupTitle: null,
      });
    });

    it('từ chối nếu Telegram user ID đã gắn với tài khoản khác hoặc user không còn active', async () => {
      mockClient.query
        .mockResolvedValueOnce({
          rows: [{ id: 'req-1', user_id: 'user-1', consumed_at: null, valid: true }],
        })
        .mockResolvedValueOnce({ rows: [{ id: 'other-user' }] })
        .mockResolvedValueOnce({ rowCount: 1 });

      await expect(repository.consumeDetailed('hash', 'tg-taken', 'tg-taken')).resolves.toEqual({
        linked: false,
        householdGroupChatId: null,
        householdGroupTitle: null,
      });

      mockClient.query
        .mockResolvedValueOnce({
          rows: [{ id: 'req-2', user_id: 'user-2', consumed_at: null, valid: true }],
        })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rowCount: 1 })
        .mockResolvedValueOnce({ rowCount: 0 });

      await expect(repository.consumeDetailed('hash', 'tg-new', 'tg-new')).resolves.toEqual({
        linked: false,
        householdGroupChatId: null,
        householdGroupTitle: null,
      });
    });

    it('tiêu thụ mã mới thành công và trả về nhóm gia đình (hoặc null nếu chưa gắn nhóm)', async () => {
      mockClient.query
        .mockResolvedValueOnce({
          rows: [{ id: 'req-3', user_id: 'user-3', consumed_at: null, valid: true }],
        })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rowCount: 1 })
        .mockResolvedValueOnce({ rowCount: 1 })
        .mockResolvedValueOnce({ rows: [] });

      await expect(repository.consumeDetailed('fresh-hash', 'tg-3', 'tg-3')).resolves.toEqual({
        linked: true,
        householdGroupChatId: null,
        householdGroupTitle: null,
      });
    });
  });

  describe('consumeGroupLink', () => {
    it('trả về INVALID khi thiếu token, thiếu household_owner_id hoặc hết hạn', async () => {
      mockClient.query.mockResolvedValueOnce({ rows: [] });
      await expect(repository.consumeGroupLink('missing', '-1001', 'Nhóm')).resolves.toEqual({
        status: 'INVALID',
      });

      mockClient.query.mockResolvedValueOnce({
        rows: [{ id: 'req-1', household_owner_id: 'owner-1', consumed_at: null, valid: false }],
      });
      await expect(repository.consumeGroupLink('expired', '-1001', 'Nhóm')).resolves.toEqual({
        status: 'INVALID',
      });
    });

    it('xử lý replay idempotent cho mã gắn nhóm đã tiêu thụ', async () => {
      mockClient.query
        .mockResolvedValueOnce({
          rows: [
            { id: 'req-1', household_owner_id: 'owner-1', consumed_at: new Date(), valid: true },
          ],
        })
        .mockResolvedValueOnce({ rows: [{ telegram_group_title: 'Camera Gia Đình' }] });

      await expect(
        repository.consumeGroupLink('replay', '-1001', 'Camera Gia Đình'),
      ).resolves.toEqual({
        status: 'LINKED',
        groupTitle: 'Camera Gia Đình',
      });

      mockClient.query
        .mockResolvedValueOnce({
          rows: [
            { id: 'req-1', household_owner_id: 'owner-1', consumed_at: new Date(), valid: true },
          ],
        })
        .mockResolvedValueOnce({ rows: [] });

      await expect(repository.consumeGroupLink('replay', '-1002', 'Nhóm khác')).resolves.toEqual({
        status: 'INVALID',
      });
    });

    it('trả về CONFLICT nếu nhóm Telegram đã thuộc hộ gia đình khác', async () => {
      mockClient.query
        .mockResolvedValueOnce({
          rows: [{ id: 'req-2', household_owner_id: 'owner-1', consumed_at: null, valid: true }],
        })
        .mockResolvedValueOnce({ rows: [{ owner_user_id: 'owner-2' }] })
        .mockResolvedValueOnce({ rowCount: 1 });

      await expect(repository.consumeGroupLink('conflict', '-1009', 'Nhóm')).resolves.toEqual({
        status: 'CONFLICT',
      });
    });

    it('gắn nhóm Telegram thành công khi token hợp lệ và không xung đột', async () => {
      mockClient.query
        .mockResolvedValueOnce({
          rows: [{ id: 'req-3', household_owner_id: 'owner-1', consumed_at: null, valid: true }],
        })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rowCount: 1 })
        .mockResolvedValueOnce({ rowCount: 1 });

      await expect(repository.consumeGroupLink('ok', '-100777', 'Nhóm Gia Đình')).resolves.toEqual({
        status: 'LINKED',
        groupTitle: 'Nhóm Gia Đình',
      });
    });
  });
});
