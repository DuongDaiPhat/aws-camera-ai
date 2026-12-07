import { ConfigService } from '@nestjs/config';
import { TelegramAdapter } from '../../../src/notifications/telegram/telegram.adapter';

describe('TelegramAdapter', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('replay edit đã áp dụng được xem là thành công, lỗi 400 khác vẫn báo lỗi', async () => {
    const adapter = new TelegramAdapter(new ConfigService({ TELEGRAM_BOT_TOKEN: 'test-only' }));
    global.fetch = jest.fn().mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            ok: false,
            error_code: 400,
            description: 'Bad Request: message is not modified',
          }),
          { status: 400 },
        ),
    );
    await expect(adapter.editMessageCaption('1', '2', 'Đã xác nhận')).resolves.toBeUndefined();
    await expect(adapter.sendMessage('1', 'Tin mới', { inline_keyboard: [] })).rejects.toThrow();
    global.fetch = jest.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          ok: false,
          error_code: 400,
          description: 'Bad Request: message to edit not found',
        }),
        { status: 400 },
      ),
    );
    await expect(adapter.editMessageText('1', '2', 'Đã xác nhận')).rejects.toThrow();
  });

  it('upload bytes bằng multipart thay vì URL MinIO nội bộ', async () => {
    const telegramFetch = jest.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          ok: true,
          result: { message_id: 42, chat: { id: 12345 } },
        }),
        { status: 200 },
      ),
    );
    global.fetch = telegramFetch;
    const config = new ConfigService({
      TELEGRAM_ENABLED: 'true',
      TELEGRAM_BOT_TOKEN: 'test-bot-token',
    });
    const adapter = new TelegramAdapter(config);

    const result = await adapter.sendPhoto('12345', Buffer.from('jpeg-bytes'), 'Cảnh báo', {
      inline_keyboard: [[{ text: 'Tôi ổn', callback_data: 'cf:abc:ok' }]],
    });

    expect(result).toEqual({ chatId: '12345', messageId: '42' });
    const request = telegramFetch.mock.calls[0][1];
    expect(request.body).toBeInstanceOf(FormData);
    expect(request.body.get('photo')).toBeInstanceOf(Blob);
    expect(request.body.get('photo')).not.toBe('http://minio:9000/snapshot.jpg');
  });

  it('tạo invite link một lần cho nhóm Telegram gia đình và kiểm tra thiếu invite_link', async () => {
    const telegramFetch = jest
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ ok: true, result: { invite_link: 'https://t.me/+abc123' } }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ ok: true, result: { invite_link: 'https://t.me/+def456' } }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 }),
      );
    global.fetch = telegramFetch;

    const adapter = new TelegramAdapter(new ConfigService({ TELEGRAM_BOT_TOKEN: 'test-token' }));

    await expect(
      adapter.createChatInviteLink('-100999888', {
        memberLimit: 1,
        expireDateUnix: 1796000000,
        name: 'CameraAI Family Invite',
      }),
    ).resolves.toEqual({ inviteLink: 'https://t.me/+abc123' });

    const firstBody = JSON.parse(telegramFetch.mock.calls[0][1].body as string);
    expect(firstBody).toEqual({
      chat_id: '-100999888',
      member_limit: 1,
      expire_date: 1796000000,
      name: 'CameraAI Family Invite',
    });

    await expect(adapter.createChatInviteLink('-100999888', {})).resolves.toEqual({
      inviteLink: 'https://t.me/+def456',
    });
    const secondBody = JSON.parse(telegramFetch.mock.calls[1][1].body as string);
    expect(secondBody).toEqual({ chat_id: '-100999888' });

    await expect(adapter.createChatInviteLink('-100999888', {})).rejects.toThrow(
      'Thiếu invite_link từ Telegram.',
    );
  });
});
