import { Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, randomBytes } from 'node:crypto';
import { TelegramLinkRepository, type HouseholdTelegramGroup } from './telegram-link.repository';

export interface TelegramLinkPayload {
  linkToken: string;
  deepLink: string | null;
  expiresAt: string;
}

export function hashTelegramLinkToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function normalizeBotUsername(raw: string | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/^@+/, '');
  return /^[A-Za-z0-9_]{3,64}$/.test(cleaned) ? cleaned : null;
}

@Injectable()
export class TelegramLinkService {
  constructor(
    private readonly repository: TelegramLinkRepository,
    @Optional() private readonly config?: ConfigService,
  ) {}

  async create(userId: string): Promise<TelegramLinkPayload> {
    const linkToken = randomBytes(32).toString('base64url');
    const expiresAt = await this.repository.create(userId, hashTelegramLinkToken(linkToken));
    return {
      linkToken,
      deepLink: this.buildUserDeepLink(linkToken),
      expiresAt: expiresAt.toISOString(),
    };
  }

  async createForMember(actorUserId: string, targetMemberId: string): Promise<TelegramLinkPayload> {
    const linkToken = randomBytes(32).toString('base64url');
    const expiresAt = await this.repository.createForMember(
      actorUserId,
      targetMemberId,
      hashTelegramLinkToken(linkToken),
    );
    return {
      linkToken,
      deepLink: this.buildUserDeepLink(linkToken),
      expiresAt: expiresAt.toISOString(),
    };
  }

  async createGroupLink(actorUserId: string): Promise<TelegramLinkPayload> {
    const linkToken = randomBytes(32).toString('base64url');
    const expiresAt = await this.repository.createGroupLink(
      actorUserId,
      hashTelegramLinkToken(linkToken),
    );
    return {
      linkToken,
      deepLink: this.buildGroupDeepLink(linkToken),
      expiresAt: expiresAt.toISOString(),
    };
  }

  getHouseholdGroup(actorUserId: string): Promise<HouseholdTelegramGroup> {
    return this.repository.getHouseholdGroup(actorUserId);
  }

  unlinkHouseholdGroup(actorUserId: string): Promise<void> {
    return this.repository.unlinkHouseholdGroup(actorUserId);
  }

  consume(token: string, telegramUserId: string, chatId: string): Promise<boolean> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return Promise.resolve(false);
    return this.repository.consume(hashTelegramLinkToken(token), telegramUserId, chatId);
  }

  private buildUserDeepLink(linkToken: string): string | null {
    const bot = normalizeBotUsername(this.config?.get<string>('TELEGRAM_BOT_USERNAME'));
    return bot ? `https://t.me/${bot}?start=join_${linkToken}` : null;
  }

  private buildGroupDeepLink(linkToken: string): string | null {
    const bot = normalizeBotUsername(this.config?.get<string>('TELEGRAM_BOT_USERNAME'));
    return bot ? `https://t.me/${bot}?startgroup=grp_${linkToken}&admin=invite_users` : null;
  }
}
