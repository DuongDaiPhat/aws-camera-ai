import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { TelegramApiError } from './telegram-api.error';
export { TelegramApiError } from './telegram-api.error';
import type {
  TelegramButtons,
  TelegramChannel,
  TelegramChatInviteLink,
  TelegramSentMessage,
} from '../notification-channel.interface';

interface TelegramResponse<Result> {
  ok: boolean;
  result?: Result;
  error_code?: number;
  description?: string;
  parameters?: { retry_after?: number };
}

interface TelegramMessageResponse {
  message_id: number;
  chat: { id: number | string };
}

@Injectable()
export class TelegramAdapter implements TelegramChannel {
  private readonly token: string | undefined;
  private readonly timeoutMs: number;
  private readonly baseUrl: string;

  constructor(config: ConfigService) {
    const base = new URL(config.get<string>('TELEGRAM_API_BASE_URL') ?? 'https://api.telegram.org');
    const local = ['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname);
    if (
      (!local && base.origin !== 'https://api.telegram.org') ||
      base.username ||
      base.password ||
      base.pathname !== '/' ||
      base.search ||
      base.hash
    ) {
      throw new Error('TELEGRAM_API_BASE_URL must be the official API or a loopback test server.');
    }
    this.baseUrl = base.origin;
    this.token = config.get<string>('TELEGRAM_BOT_TOKEN') || undefined;
    if (config.get<string>('TELEGRAM_ENABLED') === 'true' && !this.token) {
      throw new Error('TELEGRAM_BOT_TOKEN bắt buộc khi TELEGRAM_ENABLED=true.');
    }
    this.timeoutMs = Number(config.get<string>('TELEGRAM_TIMEOUT_MS') ?? 5000);
    if (!Number.isInteger(this.timeoutMs) || this.timeoutMs <= 0) {
      throw new Error('TELEGRAM_TIMEOUT_MS phải là số nguyên dương.');
    }
  }

  async sendPhoto(
    chatId: string,
    photo: Buffer,
    caption: string,
    buttons: TelegramButtons,
  ): Promise<TelegramSentMessage> {
    const form = new FormData();
    form.set('chat_id', chatId);
    form.set('caption', caption);
    form.set('reply_markup', JSON.stringify(buttons));
    form.set('photo', new Blob([new Uint8Array(photo)], { type: 'image/jpeg' }), 'snapshot.jpg');
    const message = await this.call<TelegramMessageResponse>('sendPhoto', form);
    if (!message) throw new TelegramApiError('Thiếu kết quả gửi ảnh Telegram.', null);
    return { chatId: String(message.chat.id), messageId: String(message.message_id) };
  }

  async sendMessage(
    chatId: string,
    text: string,
    buttons: TelegramButtons,
  ): Promise<TelegramSentMessage> {
    const message = await this.call<TelegramMessageResponse>('sendMessage', {
      chat_id: chatId,
      text,
      reply_markup: buttons,
    });
    if (!message) throw new TelegramApiError('Thiếu kết quả gửi tin Telegram.', null);
    return { chatId: String(message.chat.id), messageId: String(message.message_id) };
  }

  async answerCallbackQuery(callbackQueryId: string, text: string): Promise<void> {
    await this.call<boolean>('answerCallbackQuery', { callback_query_id: callbackQueryId, text });
  }

  async editMessageCaption(chatId: string, messageId: string, caption: string): Promise<void> {
    await this.call<unknown>('editMessageCaption', {
      chat_id: chatId,
      message_id: messageId,
      caption,
      reply_markup: { inline_keyboard: [] },
    });
  }

  async editMessageText(chatId: string, messageId: string, text: string): Promise<void> {
    await this.call<unknown>('editMessageText', {
      chat_id: chatId,
      message_id: messageId,
      text,
      reply_markup: { inline_keyboard: [] },
    });
  }

  async editMessageReplyMarkup(chatId: string, messageId: string): Promise<void> {
    await this.call<unknown>('editMessageReplyMarkup', {
      chat_id: chatId,
      message_id: messageId,
      reply_markup: { inline_keyboard: [] },
    });
  }

  async createChatInviteLink(
    chatId: string,
    options: { memberLimit?: number; expireDateUnix?: number; name?: string },
  ): Promise<TelegramChatInviteLink> {
    const result = await this.call<{ invite_link?: string }>('createChatInviteLink', {
      chat_id: chatId,
      ...(options.memberLimit !== undefined ? { member_limit: options.memberLimit } : {}),
      ...(options.expireDateUnix !== undefined ? { expire_date: options.expireDateUnix } : {}),
      ...(options.name !== undefined ? { name: options.name } : {}),
    });
    if (!result?.invite_link) {
      throw new TelegramApiError('Thiếu invite_link từ Telegram.', null);
    }
    return { inviteLink: result.invite_link };
  }

  private async call<Result>(method: string, body: object | FormData): Promise<Result | undefined> {
    if (!this.token) throw new TelegramApiError('Telegram chưa được cấu hình.', 401);
    const isForm = body instanceof FormData;
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}/bot${this.token}/${method}`, {
        method: 'POST',
        headers: isForm ? undefined : { 'Content-Type': 'application/json' },
        body: isForm ? body : JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      // A timeout can occur after Telegram accepted the message; delivery is uncertain.
      throw new TelegramApiError('Không nhận được phản hồi từ Telegram.', null);
    }

    return this.parseResponse<Result>(response, method);
  }

  private async parseResponse<Result>(
    response: Response,
    method: string,
  ): Promise<Result | undefined> {
    let data: TelegramResponse<Result>;
    try {
      data = (await response.json()) as TelegramResponse<Result>;
    } catch {
      throw new TelegramApiError('Phản hồi Telegram không hợp lệ.', response.status);
    }
    if (!response.ok || !data.ok || data.result === undefined) {
      // Telegram có thể đã sửa tin trước khi kết nối bị ngắt. Replay edit là thành công.
      if (
        method.startsWith('editMessage') &&
        data.error_code === 400 &&
        data.description?.includes('message is not modified')
      )
        return undefined;
      throw new TelegramApiError(
        `Telegram trả mã ${data.error_code ?? response.status}.`,
        data.error_code ?? response.status,
        data.parameters?.retry_after ?? null,
      );
    }
    return data.result;
  }
}
