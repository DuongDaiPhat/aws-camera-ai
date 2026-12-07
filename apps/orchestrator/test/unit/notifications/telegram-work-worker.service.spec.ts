import { ConfigService } from '@nestjs/config';
import { TelegramApiError } from '../../../src/notifications/telegram/telegram-api.error';
import type { TelegramChannel } from '../../../src/notifications/notification-channel.interface';
import type { TelegramCallbackService } from '../../../src/notifications/telegram/telegram-callback.service';
import type { TelegramLinkRepository } from '../../../src/notifications/telegram/telegram-link.repository';
import { TelegramWorkConfig } from '../../../src/notifications/telegram/telegram-work.config';
import {
  TelegramWorkWorker,
  buildConfirmationText,
} from '../../../src/notifications/telegram/telegram-work-worker.service';
import type {
  TelegramEditJob,
  TelegramInboxJob,
  TelegramWorkRepository,
} from '../../../src/notifications/telegram/telegram-work.repository';

describe('TelegramWorkConfig & TelegramWorkWorker', () => {
  const repository = {
    claimInbox: jest.fn(),
    saveOutcome: jest.fn(),
    finishInbox: jest.fn(),
    retryInbox: jest.fn(),
    enqueueEdits: jest.fn(),
    claimEdit: jest.fn(),
    finishEdit: jest.fn(),
    retryEdit: jest.fn(),
  };
  const callbacks = { confirm: jest.fn() };
  const links = {
    consume: jest.fn(),
    consumeDetailed: jest.fn(),
    consumeGroupLink: jest.fn(),
  };
  const telegram = {
    sendPhoto: jest.fn(),
    sendMessage: jest.fn(),
    answerCallbackQuery: jest.fn(),
    editMessageCaption: jest.fn(),
    editMessageText: jest.fn(),
    editMessageReplyMarkup: jest.fn(),
    createChatInviteLink: jest.fn(),
  };

  function makeWorker(overrides: Record<string, string> = {}) {
    const config = new TelegramWorkConfig(
      new ConfigService({
        TELEGRAM_ENABLED: 'true',
        TELEGRAM_WORK_BATCH_SIZE: '1',
        TELEGRAM_GROUP_INVITE_TTL_SECONDS: '600',
        ...overrides,
      }),
    );
    return new TelegramWorkWorker(
      config,
      repository as unknown as TelegramWorkRepository,
      callbacks as unknown as TelegramCallbackService,
      links as unknown as TelegramLinkRepository,
      telegram as unknown as TelegramChannel,
    );
  }

  beforeEach(() => {
    jest.clearAllMocks();
    repository.enqueueEdits.mockResolvedValue(undefined);
    repository.claimEdit.mockResolvedValue(null);
    repository.saveOutcome.mockResolvedValue(undefined);
    repository.finishInbox.mockResolvedValue(undefined);
    repository.retryInbox.mockResolvedValue(undefined);
    repository.finishEdit.mockResolvedValue(undefined);
    repository.retryEdit.mockResolvedValue(undefined);
    telegram.sendMessage.mockResolvedValue({ chatId: '12345', messageId: '1' });
    telegram.answerCallbackQuery.mockResolvedValue(undefined);
  });

  it('đọc cấu hình TelegramWorkConfig và kiểm tra ràng buộc lease', () => {
    const config = new TelegramWorkConfig(
      new ConfigService({
        TELEGRAM_ENABLED: 'true',
        TELEGRAM_GROUP_INVITE_TTL_SECONDS: '900',
      }),
    );
    expect(config.enabled).toBe(true);
    expect(config.groupInviteTtlSeconds).toBe(900);

    expect(
      () =>
        new TelegramWorkConfig(
          new ConfigService({
            TELEGRAM_WORK_LEASE_SECONDS: '5',
            TELEGRAM_TIMEOUT_MS: '5000',
          }),
        ),
    ).toThrow('Telegram work lease phải dài hơn hai lần HTTP timeout.');

    expect(
      () =>
        new TelegramWorkConfig(
          new ConfigService({
            TELEGRAM_GROUP_INVITE_TTL_SECONDS: '0',
          }),
        ),
    ).toThrow('TELEGRAM_GROUP_INVITE_TTL_SECONDS phải là số nguyên dương.');
  });

  it('xử lý LINK thất bại khi token không hợp lệ hoặc hết hạn', async () => {
    const job: TelegramInboxJob = {
      update_id: '1',
      update_body: { kind: 'LINK', actorId: '123', chatId: '123', tokenHash: 'h1' },
      attempt_count: 1,
      lease_token: 'lease-1',
      outcome: null,
    };
    repository.claimInbox.mockResolvedValueOnce(job);
    links.consumeDetailed.mockResolvedValueOnce({
      linked: false,
      householdGroupChatId: null,
      householdGroupTitle: null,
    });

    await makeWorker().runOnce();

    expect(repository.saveOutcome).toHaveBeenCalledWith(
      job,
      'Mã liên kết không hợp lệ hoặc đã hết hạn.',
    );
    expect(telegram.sendMessage).toHaveBeenCalledWith(
      '123',
      'Mã liên kết không hợp lệ hoặc đã hết hạn.',
      { inline_keyboard: [] },
    );
    expect(repository.finishInbox).toHaveBeenCalledWith(job);
  });

  it('xử lý LINK thành công khi hộ chưa gắn nhóm Telegram', async () => {
    const job: TelegramInboxJob = {
      update_id: '2',
      update_body: { kind: 'LINK', actorId: '123', chatId: '123', tokenHash: 'h2' },
      attempt_count: 1,
      lease_token: 'lease-2',
      outcome: null,
    };
    repository.claimInbox.mockResolvedValueOnce(job);
    links.consumeDetailed.mockResolvedValueOnce({
      linked: true,
      householdGroupChatId: null,
      householdGroupTitle: null,
    });

    await makeWorker().runOnce();

    expect(telegram.createChatInviteLink).not.toHaveBeenCalled();
    expect(telegram.sendMessage).toHaveBeenCalledWith(
      '123',
      'Đã liên kết Telegram với tài khoản CameraAI.',
      { inline_keyboard: [] },
    );
    expect(repository.finishInbox).toHaveBeenCalledWith(job);
  });

  it('xử lý LINK thành công kèm tạo nút mời vào nhóm gia đình', async () => {
    const job: TelegramInboxJob = {
      update_id: '3',
      update_body: { kind: 'LINK', actorId: '123', chatId: '123', tokenHash: 'h3' },
      attempt_count: 1,
      lease_token: 'lease-3',
      outcome: null,
    };
    repository.claimInbox.mockResolvedValueOnce(job);
    links.consumeDetailed.mockResolvedValueOnce({
      linked: true,
      householdGroupChatId: '-100999',
      householdGroupTitle: 'Nhà An Toàn',
    });
    telegram.createChatInviteLink.mockResolvedValueOnce({ inviteLink: 'https://t.me/+one-time' });

    await makeWorker().runOnce();

    expect(telegram.createChatInviteLink).toHaveBeenCalledWith(
      '-100999',
      expect.objectContaining({ memberLimit: 1, name: 'CameraAI Family Invite' }),
    );
    expect(telegram.sendMessage).toHaveBeenCalledWith(
      '123',
      expect.stringContaining('Vào nhóm Nhà An Toàn'.replace('Vào nhóm ', '')),
      {
        inline_keyboard: [[{ text: 'Vào nhóm Nhà An Toàn', url: 'https://t.me/+one-time' }]],
      },
    );
    expect(repository.finishInbox).toHaveBeenCalledWith(job);
  });

  it('vẫn hoàn tất liên kết cá nhân khi bot thiếu quyền tạo invite link (lỗi permanent)', async () => {
    const job: TelegramInboxJob = {
      update_id: '4',
      update_body: { kind: 'LINK', actorId: '123', chatId: '123', tokenHash: 'h4' },
      attempt_count: 1,
      lease_token: 'lease-4',
      outcome: null,
    };
    repository.claimInbox.mockResolvedValueOnce(job);
    links.consumeDetailed.mockResolvedValueOnce({
      linked: true,
      householdGroupChatId: '-100999',
      householdGroupTitle: null,
    });
    telegram.createChatInviteLink.mockRejectedValueOnce(new TelegramApiError('Forbidden', 403));

    await makeWorker().runOnce();

    expect(repository.saveOutcome).toHaveBeenCalledWith(
      job,
      expect.stringContaining('Bot chưa có quyền Admin (Invite Users via Link)'),
    );
    expect(telegram.sendMessage).toHaveBeenCalledWith(
      '123',
      expect.stringContaining('Bot chưa có quyền Admin'),
      { inline_keyboard: [] },
    );
    expect(repository.finishInbox).toHaveBeenCalledWith(job);
  });

  it('lên lịch retryInbox khi createChatInviteLink gặp lỗi tạm thời', async () => {
    const job: TelegramInboxJob = {
      update_id: '5',
      update_body: { kind: 'LINK', actorId: '123', chatId: '123', tokenHash: 'h5' },
      attempt_count: 1,
      lease_token: 'lease-5',
      outcome: null,
    };
    repository.claimInbox.mockResolvedValueOnce(job);
    links.consumeDetailed.mockResolvedValueOnce({
      linked: true,
      householdGroupChatId: '-100999',
      householdGroupTitle: 'Nhóm',
    });
    telegram.createChatInviteLink.mockRejectedValueOnce(
      new TelegramApiError('Rate limited', 429, 5),
    );

    await makeWorker().runOnce();

    expect(repository.retryInbox).toHaveBeenCalledWith(job, 'TELEGRAM_429', 5, false);
    expect(repository.finishInbox).not.toHaveBeenCalled();
  });

  it('fallback sang links.consume khi repository không cung cấp consumeDetailed', async () => {
    const job: TelegramInboxJob = {
      update_id: '6',
      update_body: { kind: 'LINK', actorId: '123', chatId: '123', tokenHash: 'h6' },
      attempt_count: 1,
      lease_token: 'lease-6',
      outcome: null,
    };
    repository.claimInbox.mockResolvedValueOnce(job);
    const minimalLinks = {
      consume: jest.fn().mockResolvedValueOnce(true),
      consumeGroupLink: jest.fn(),
    };
    const config = new TelegramWorkConfig(
      new ConfigService({ TELEGRAM_ENABLED: 'true', TELEGRAM_WORK_BATCH_SIZE: '1' }),
    );
    const worker = new TelegramWorkWorker(
      config,
      repository as unknown as TelegramWorkRepository,
      callbacks as unknown as TelegramCallbackService,
      minimalLinks as unknown as TelegramLinkRepository,
      telegram as unknown as TelegramChannel,
    );

    await worker.runOnce();

    expect(minimalLinks.consume).toHaveBeenCalledWith('h6', '123', '123');
    expect(telegram.sendMessage).toHaveBeenCalledWith(
      '123',
      'Đã liên kết Telegram với tài khoản CameraAI.',
      { inline_keyboard: [] },
    );
  });

  it.each([
    [
      'LINKED',
      { status: 'LINKED', groupTitle: 'Nhà' },
      'Đã kết nối nhóm Telegram này với hộ gia đình CameraAI. Thành viên quét mã QR sẽ nhận nút tham gia nhóm.',
    ],
    ['CONFLICT', { status: 'CONFLICT' }, 'Nhóm Telegram này đã được gắn với một hộ gia đình khác.'],
    ['INVALID', { status: 'INVALID' }, 'Mã gắn nhóm không hợp lệ hoặc đã hết hạn.'],
  ] as const)('xử lý GROUP_LINK trạng thái %s', async (_label, repoResult, expectedOutcome) => {
    const job: TelegramInboxJob = {
      update_id: '7',
      update_body: {
        kind: 'GROUP_LINK',
        actorId: '123',
        chatId: '-100999',
        chatTitle: 'Nhà',
        tokenHash: 'grp-h',
      },
      attempt_count: 1,
      lease_token: 'lease-7',
      outcome: null,
    };
    repository.claimInbox.mockResolvedValueOnce(job);
    links.consumeGroupLink.mockResolvedValueOnce(repoResult);

    await makeWorker().runOnce();

    expect(links.consumeGroupLink).toHaveBeenCalledWith('grp-h', '-100999', 'Nhà');
    expect(repository.saveOutcome).toHaveBeenCalledWith(job, expectedOutcome);
    expect(telegram.sendMessage).toHaveBeenCalledWith('-100999', expectedOutcome, {
      inline_keyboard: [],
    });
    expect(repository.finishInbox).toHaveBeenCalledWith(job);
  });

  it('xử lý CALLBACK, IGNORED và lỗi permanent khi trả lời Telegram', async () => {
    const callbackJob: TelegramInboxJob = {
      update_id: '8',
      update_body: {
        kind: 'CALLBACK',
        updateId: 8,
        callbackId: 'cb-8',
        actorId: '123',
        chatId: '123',
        messageId: '42',
        data: 'cf:abc:ok',
      },
      attempt_count: 1,
      lease_token: 'lease-8',
      outcome: null,
    };
    repository.claimInbox.mockResolvedValueOnce(callbackJob);
    callbacks.confirm.mockResolvedValueOnce('Đã xác nhận');
    telegram.answerCallbackQuery.mockRejectedValueOnce(new TelegramApiError('Expired query', 400));

    await makeWorker().runOnce();
    expect(repository.finishInbox).toHaveBeenCalledWith(callbackJob);

    const ignoredJob: TelegramInboxJob = {
      update_id: '9',
      update_body: { kind: 'IGNORED', updateId: 9 },
      attempt_count: 1,
      lease_token: 'lease-9',
      outcome: null,
    };
    repository.claimInbox.mockResolvedValueOnce(ignoredJob);
    await makeWorker().runOnce();
    expect(repository.saveOutcome).toHaveBeenCalledWith(ignoredJob, 'IGNORED');
    expect(repository.finishInbox).toHaveBeenCalledWith(ignoredJob);
  });

  it('xử lý các nhánh edit tin nhắn và buildConfirmationText', async () => {
    const baseEdit: TelegramEditJob = {
      notification_id: 'notif-1',
      attempt_count: 1,
      lease_token: 'edit-lease',
      provider_chat_id: '-100999',
      provider_message_id: '55',
      telegram_message_kind: 'PHOTO',
      telegram_message_text: 'Cảnh báo',
      full_name: 'Chủ Hộ',
      responded_at: new Date('2026-12-01T08:00:00Z'),
      response: 'IM_OK',
      timezone: 'Asia/Ho_Chi_Minh',
    };
    repository.claimInbox.mockResolvedValue(null);
    repository.claimEdit.mockResolvedValueOnce(baseEdit);
    await makeWorker().runOnce();
    expect(telegram.editMessageCaption).toHaveBeenCalledWith(
      '-100999',
      '55',
      expect.stringContaining('Tôi ổn'),
    );
    expect(repository.finishEdit).toHaveBeenCalledWith(baseEdit);

    const textEdit: TelegramEditJob = {
      ...baseEdit,
      telegram_message_kind: 'TEXT',
      response: 'NEED_HELP',
    };
    repository.claimEdit.mockResolvedValueOnce(textEdit);
    await makeWorker().runOnce();
    expect(telegram.editMessageText).toHaveBeenCalledWith(
      '-100999',
      '55',
      expect.stringContaining('Cần giúp đỡ'),
    );

    const legacyEdit: TelegramEditJob = {
      ...baseEdit,
      telegram_message_kind: null,
      full_name: null,
    };
    repository.claimEdit.mockResolvedValueOnce(legacyEdit);
    telegram.editMessageReplyMarkup.mockRejectedValueOnce(new Error('network'));
    await makeWorker().runOnce();
    expect(repository.retryEdit).toHaveBeenCalledWith(
      legacyEdit,
      'PROCESSING_ERROR',
      expect.any(Number),
      false,
    );

    expect(buildConfirmationText(legacyEdit)).toContain('Người chăm sóc');
  });
});
