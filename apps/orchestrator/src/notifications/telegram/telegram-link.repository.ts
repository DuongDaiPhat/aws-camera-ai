import {
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { PoolClient } from 'pg';
import { DatabaseService } from '../../database/database.service';

const LINK_TTL_MINUTES = 10;
const LINK_RATE_LIMIT_SECONDS = 60;

interface LinkRequestRow {
  expires_at: Date;
}

export interface ConsumeUserLinkResult {
  linked: boolean;
  householdGroupChatId: string | null;
  householdGroupTitle: string | null;
}

export type ConsumeGroupLinkResult =
  { status: 'LINKED'; groupTitle: string | null } | { status: 'CONFLICT' } | { status: 'INVALID' };

export interface HouseholdTelegramGroup {
  linked: boolean;
  groupTitle: string | null;
  linkedAt: string | null;
  groupAlertsEnabled: boolean;
}

@Injectable()
export class TelegramLinkRepository {
  constructor(private readonly database: DatabaseService) {}

  async create(userId: string, tokenHash: string): Promise<Date> {
    return this.database.transaction(async (client) => {
      return this.insertUserLinkRequest(client, userId, tokenHash);
    });
  }

  async createForMember(
    actorUserId: string,
    targetMemberId: string,
    tokenHash: string,
  ): Promise<Date> {
    return this.database.transaction(async (client) => {
      const actor = await client.query<{ role: string }>(
        'SELECT role FROM users WHERE id = $1 AND is_active = TRUE FOR SHARE',
        [actorUserId],
      );
      if (!actor.rows[0] || !['ADMIN', 'CAREGIVER'].includes(actor.rows[0].role)) {
        throw new ForbiddenException(
          'Chỉ chủ hộ hoặc quản trị viên mới có quyền tạo mã cho thành viên.',
        );
      }
      const member = await client.query<{ id: string }>(
        `SELECT id FROM users
         WHERE id = $1 AND is_active = TRUE AND shares_camera_household($2, id)
         FOR UPDATE`,
        [targetMemberId, actorUserId],
      );
      if (!member.rows[0]) {
        throw new NotFoundException('Không tìm thấy thành viên hợp lệ trong hộ gia đình.');
      }
      return this.insertUserLinkRequest(client, targetMemberId, tokenHash);
    });
  }

  async createGroupLink(actorUserId: string, tokenHash: string): Promise<Date> {
    return this.database.transaction(async (client) => {
      const actor = await client.query<{ role: string; household_owner_id: string }>(
        `SELECT role, COALESCE(household_owner_id, id) AS household_owner_id
         FROM users WHERE id = $1 AND is_active = TRUE FOR UPDATE`,
        [actorUserId],
      );
      const row = actor.rows[0];
      if (!row || !['ADMIN', 'CAREGIVER'].includes(row.role)) {
        throw new ForbiddenException(
          'Chỉ chủ hộ hoặc quản trị viên mới có quyền gắn nhóm Telegram.',
        );
      }

      const recent = await client.query<{ too_soon: boolean }>(
        `SELECT created_at > now() - ($2 * interval '1 second') AS too_soon
         FROM telegram_link_requests
         WHERE household_owner_id = $1 AND purpose = 'GROUP_LINK'
         ORDER BY created_at DESC LIMIT 1`,
        [row.household_owner_id, LINK_RATE_LIMIT_SECONDS],
      );
      if (recent.rows[0]?.too_soon) {
        throw new HttpException(
          'Vui lòng chờ một phút trước khi tạo mã gắn nhóm mới.',
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }

      await client.query(
        `UPDATE telegram_link_requests
         SET consumed_at = now()
         WHERE household_owner_id = $1 AND purpose = 'GROUP_LINK' AND consumed_at IS NULL`,
        [row.household_owner_id],
      );

      const result = await client.query<LinkRequestRow>(
        `INSERT INTO telegram_link_requests (user_id, token_hash, expires_at, purpose, household_owner_id)
         VALUES ($1, $2, now() + ($3 * interval '1 minute'), 'GROUP_LINK', $4)
         RETURNING expires_at`,
        [actorUserId, tokenHash, LINK_TTL_MINUTES, row.household_owner_id],
      );
      return result.rows[0].expires_at;
    });
  }

  async getHouseholdGroup(actorUserId: string): Promise<HouseholdTelegramGroup> {
    const result = await this.database.query<{
      telegram_group_chat_id: string | null;
      telegram_group_title: string | null;
      telegram_group_linked_at: Date | null;
      telegram_group_alerts_enabled: boolean | null;
    }>(
      `SELECT hs.telegram_group_chat_id, hs.telegram_group_title,
              hs.telegram_group_linked_at, hs.telegram_group_alerts_enabled
       FROM users u
       LEFT JOIN household_settings hs ON hs.owner_user_id = COALESCE(u.household_owner_id, u.id)
       WHERE u.id = $1 AND u.is_active = TRUE`,
      [actorUserId],
    );
    const row = result.rows[0];
    return {
      linked: Boolean(row?.telegram_group_chat_id),
      groupTitle: row?.telegram_group_title ?? null,
      linkedAt: row?.telegram_group_linked_at ? row.telegram_group_linked_at.toISOString() : null,
      groupAlertsEnabled: row?.telegram_group_alerts_enabled ?? true,
    };
  }

  async unlinkHouseholdGroup(actorUserId: string): Promise<void> {
    await this.database.transaction(async (client) => {
      const actor = await client.query<{ role: string; household_owner_id: string }>(
        `SELECT role, COALESCE(household_owner_id, id) AS household_owner_id
         FROM users WHERE id = $1 AND is_active = TRUE FOR SHARE`,
        [actorUserId],
      );
      const row = actor.rows[0];
      if (!row || !['ADMIN', 'CAREGIVER'].includes(row.role)) {
        throw new ForbiddenException(
          'Chỉ chủ hộ hoặc quản trị viên mới có quyền hủy liên kết nhóm.',
        );
      }
      await client.query(
        `UPDATE household_settings
         SET telegram_group_chat_id = NULL,
             telegram_group_title = NULL,
             telegram_group_linked_at = NULL,
             updated_at = now()
         WHERE owner_user_id = $1`,
        [row.household_owner_id],
      );
    });
  }

  async consume(tokenHash: string, telegramUserId: string, chatId: string): Promise<boolean> {
    const result = await this.consumeDetailed(tokenHash, telegramUserId, chatId);
    return result.linked;
  }

  async consumeDetailed(
    tokenHash: string,
    telegramUserId: string,
    chatId: string,
  ): Promise<ConsumeUserLinkResult> {
    return this.database.transaction(async (client) => {
      const result = await client.query<{
        id: string;
        user_id: string;
        consumed_at: Date | null;
        valid: boolean;
      }>(
        `SELECT id, user_id, consumed_at, expires_at > now() AS valid
         FROM telegram_link_requests
         WHERE token_hash = $1 AND purpose = 'USER_LINK' FOR UPDATE`,
        [tokenHash],
      );
      const request = result.rows[0];
      if (!request) {
        return { linked: false, householdGroupChatId: null, householdGroupTitle: null };
      }

      if (request.consumed_at) {
        const linked = await client.query<{ id: string }>(
          `SELECT id FROM users
           WHERE id = $1 AND telegram_user_id = $2 AND telegram_chat_id = $3
                 AND telegram_linked_at IS NOT NULL AND is_active = TRUE LIMIT 1`,
          [request.user_id, telegramUserId, chatId],
        );
        if (!linked.rows[0]) {
          return { linked: false, householdGroupChatId: null, householdGroupTitle: null };
        }
        const group = await this.findHouseholdGroupByUser(client, request.user_id);
        return { linked: true, ...group };
      }

      if (!request.valid) {
        return { linked: false, householdGroupChatId: null, householdGroupTitle: null };
      }

      const existing = await client.query<{ id: string }>(
        `SELECT id FROM users WHERE telegram_user_id = $1 AND id <> $2 LIMIT 1`,
        [telegramUserId, request.user_id],
      );
      await client.query('UPDATE telegram_link_requests SET consumed_at = now() WHERE id = $1', [
        request.id,
      ]);
      if (existing.rows[0]) {
        return { linked: false, householdGroupChatId: null, householdGroupTitle: null };
      }

      const linked = await client.query(
        `UPDATE users SET telegram_user_id = $2, telegram_chat_id = $3,
                          telegram_linked_at = now()
         WHERE id = $1 AND is_active = TRUE`,
        [request.user_id, telegramUserId, chatId],
      );
      if (linked.rowCount !== 1) {
        return { linked: false, householdGroupChatId: null, householdGroupTitle: null };
      }

      const group = await this.findHouseholdGroupByUser(client, request.user_id);
      return { linked: true, ...group };
    });
  }

  async consumeGroupLink(
    tokenHash: string,
    groupChatId: string,
    groupTitle: string | null,
  ): Promise<ConsumeGroupLinkResult> {
    return this.database.transaction(async (client) => {
      const result = await client.query<{
        id: string;
        household_owner_id: string | null;
        consumed_at: Date | null;
        valid: boolean;
      }>(
        `SELECT id, household_owner_id, consumed_at, expires_at > now() AS valid
         FROM telegram_link_requests
         WHERE token_hash = $1 AND purpose = 'GROUP_LINK' FOR UPDATE`,
        [tokenHash],
      );
      const request = result.rows[0];
      if (!request || !request.household_owner_id) return { status: 'INVALID' };

      if (request.consumed_at) {
        const linked = await client.query<{ telegram_group_title: string | null }>(
          `SELECT telegram_group_title FROM household_settings
           WHERE owner_user_id = $1 AND telegram_group_chat_id = $2 LIMIT 1`,
          [request.household_owner_id, groupChatId],
        );
        return linked.rows[0]
          ? { status: 'LINKED', groupTitle: linked.rows[0].telegram_group_title }
          : { status: 'INVALID' };
      }

      if (!request.valid) return { status: 'INVALID' };

      const conflict = await client.query<{ owner_user_id: string }>(
        `SELECT owner_user_id FROM household_settings
         WHERE telegram_group_chat_id = $1 AND owner_user_id <> $2 LIMIT 1`,
        [groupChatId, request.household_owner_id],
      );
      await client.query('UPDATE telegram_link_requests SET consumed_at = now() WHERE id = $1', [
        request.id,
      ]);
      if (conflict.rows[0]) return { status: 'CONFLICT' };

      await client.query(
        `INSERT INTO household_settings (
           owner_user_id, telegram_group_chat_id, telegram_group_title, telegram_group_linked_at, updated_at
         )
         VALUES ($1, $2, $3, now(), now())
         ON CONFLICT (owner_user_id) DO UPDATE SET
           telegram_group_chat_id = EXCLUDED.telegram_group_chat_id,
           telegram_group_title = EXCLUDED.telegram_group_title,
           telegram_group_linked_at = now(),
           updated_at = now()`,
        [request.household_owner_id, groupChatId, groupTitle],
      );
      return { status: 'LINKED', groupTitle };
    });
  }

  private async insertUserLinkRequest(
    client: PoolClient,
    userId: string,
    tokenHash: string,
  ): Promise<Date> {
    const user = await client.query<{ id: string }>(
      'SELECT id FROM users WHERE id = $1 AND is_active = TRUE FOR UPDATE',
      [userId],
    );
    if (!user.rows[0]) throw new Error('Không tìm thấy tài khoản đang hoạt động.');

    const recent = await client.query<{ too_soon: boolean }>(
      `SELECT created_at > now() - ($2 * interval '1 second') AS too_soon
       FROM telegram_link_requests
       WHERE user_id = $1 AND purpose = 'USER_LINK'
       ORDER BY created_at DESC LIMIT 1`,
      [userId, LINK_RATE_LIMIT_SECONDS],
    );
    if (recent.rows[0]?.too_soon) {
      throw new HttpException(
        'Vui lòng chờ một phút trước khi tạo mã mới.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    await client.query(
      `UPDATE telegram_link_requests
       SET consumed_at = now()
       WHERE user_id = $1 AND purpose = 'USER_LINK' AND consumed_at IS NULL`,
      [userId],
    );
    const result = await client.query<LinkRequestRow>(
      `INSERT INTO telegram_link_requests (user_id, token_hash, expires_at, purpose)
       VALUES ($1, $2, now() + ($3 * interval '1 minute'), 'USER_LINK')
       RETURNING expires_at`,
      [userId, tokenHash, LINK_TTL_MINUTES],
    );
    return result.rows[0].expires_at;
  }

  private async findHouseholdGroupByUser(
    client: PoolClient,
    userId: string,
  ): Promise<{ householdGroupChatId: string | null; householdGroupTitle: string | null }> {
    const result = await client.query<{
      telegram_group_chat_id: string | null;
      telegram_group_title: string | null;
    }>(
      `SELECT hs.telegram_group_chat_id, hs.telegram_group_title
       FROM users u
       JOIN household_settings hs ON hs.owner_user_id = COALESCE(u.household_owner_id, u.id)
       WHERE u.id = $1 AND hs.telegram_group_chat_id IS NOT NULL
       LIMIT 1`,
      [userId],
    );
    const row = result.rows[0];
    return {
      householdGroupChatId: row?.telegram_group_chat_id ?? null,
      householdGroupTitle: row?.telegram_group_title ?? null,
    };
  }
}
