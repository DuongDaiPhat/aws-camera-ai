import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { isEmail } from 'class-validator';
import { DatabaseService } from '../database/database.service';
import { readNotificationConfig } from './notification-cloud.config';
import { NotificationRegistrationProvider } from './notification-registration.provider';
import { nextVerificationRequestCount } from './alert-verification-limit';

type EmailPreference = { enabled: boolean; email?: string };
type EmailSetting = {
  available: boolean;
  accountEmail: string;
  email: string;
  enabled: boolean;
  status: 'OFF' | 'PENDING' | 'VERIFIED';
  confirmationSent: boolean;
  pendingEmail: string | null;
  pendingConfirmationSent: boolean;
};
type EmailRow = {
  enabled: boolean;
  email: string;
  registration_id: string;
  topic_arn: string;
  requested_at: Date;
  requests_today: number;
  confirmation_sent: boolean;
  verified_at: Date | null;
  pending_email: string | null;
  pending_registration_id: string | null;
  pending_topic_arn: string | null;
  pending_requested_at: Date | null;
  pending_confirmation_sent: boolean;
};
type PendingVerificationRow = {
  registration_id: string;
  topic_arn: string;
  email: string;
  is_pending_change?: boolean;
};

const PENDING_TIMEOUT_MS = 3 * 24 * 60 * 60 * 1000;
const CLEAR_PENDING_SQL =
  'pending_email=NULL,pending_registration_id=NULL,pending_topic_arn=NULL,pending_requested_at=NULL,pending_confirmation_sent=false,pending_checked_at=NULL';

@Injectable()
export class EmailNotificationSettingsService implements OnModuleInit, OnModuleDestroy {
  private readonly prefix: string | undefined;
  private readonly logger = new Logger(EmailNotificationSettingsService.name);
  private timer?: NodeJS.Timeout;
  private checking?: Promise<void>;

  constructor(
    config: ConfigService,
    private readonly db: DatabaseService,
    @Inject(NotificationRegistrationProvider)
    private readonly sns: Pick<NotificationRegistrationProvider, 'register' | 'confirmed'>,
  ) {
    this.prefix = readNotificationConfig(config).emailTopicPrefix;
  }

  onModuleInit(): void {
    if (!this.prefix) return;
    this.timer = setInterval(() => {
      if (this.checking) return;
      this.checking = this.verifyPending()
        .catch(() => this.logger.warn('Email confirmation check will retry'))
        .finally(() => {
          this.checking = undefined;
        });
    }, 15_000).unref();
  }

  async onModuleDestroy(): Promise<void> {
    clearInterval(this.timer);
    await this.checking;
  }

  async verifyPending(): Promise<void> {
    if (!this.prefix) return;
    const { rows } = await this.db.query<PendingVerificationRow>(
      `WITH due AS (
         SELECT p.user_id, (p.pending_email IS NOT NULL) AS is_pending_change
         FROM user_email_alert_settings p JOIN users u ON u.id=p.user_id
         WHERE u.is_active AND p.enabled AND (
           (
             p.confirmation_sent AND p.verified_at IS NULL
             AND p.topic_arn=($1 || p.registration_id::text)
             AND p.requested_at > clock_timestamp() - interval '3 days'
             AND (p.checked_at IS NULL OR p.checked_at < clock_timestamp() - interval '15 seconds')
           ) OR (
             p.verified_at IS NOT NULL AND p.pending_confirmation_sent AND p.pending_email IS NOT NULL
             AND p.pending_topic_arn=($1 || p.pending_registration_id::text)
             AND p.pending_requested_at > clock_timestamp() - interval '3 days'
             AND (p.pending_checked_at IS NULL OR p.pending_checked_at < clock_timestamp() - interval '15 seconds')
           )
         )
         ORDER BY COALESCE(p.pending_checked_at, p.checked_at) NULLS FIRST,
           COALESCE(p.pending_requested_at, p.requested_at)
         LIMIT 10 FOR UPDATE OF p SKIP LOCKED
       ) UPDATE user_email_alert_settings p SET
           checked_at=CASE WHEN due.is_pending_change THEN p.checked_at ELSE clock_timestamp() END,
           pending_checked_at=CASE WHEN due.is_pending_change THEN clock_timestamp() ELSE p.pending_checked_at END
       FROM due WHERE p.user_id=due.user_id
       RETURNING
         due.is_pending_change,
         CASE WHEN due.is_pending_change THEN p.pending_registration_id ELSE p.registration_id END AS registration_id,
         CASE WHEN due.is_pending_change THEN p.pending_topic_arn ELSE p.topic_arn END AS topic_arn,
         CASE WHEN due.is_pending_change THEN p.pending_email ELSE p.email END AS email`,
      [this.prefix],
    );
    await Promise.all(
      rows.map(async (row) => {
        if (await this.sns.confirmed(row.topic_arn, row.email).catch(() => false)) {
          if (row.is_pending_change) {
            await this.db.query(
              `UPDATE user_email_alert_settings
               SET email=pending_email,registration_id=pending_registration_id,topic_arn=pending_topic_arn,
                   confirmation_sent=true,checked_at=clock_timestamp(),verified_at=clock_timestamp(),
                   ${CLEAR_PENDING_SQL}
               WHERE pending_registration_id=$1 AND enabled AND verified_at IS NOT NULL AND pending_confirmation_sent`,
              [row.registration_id],
            );
          } else {
            await this.db.query(
              `UPDATE user_email_alert_settings SET verified_at=clock_timestamp()
               WHERE registration_id=$1 AND enabled AND confirmation_sent AND verified_at IS NULL`,
              [row.registration_id],
            );
          }
        }
      }),
    );
  }

  async get(user: string): Promise<EmailSetting> {
    const {
      rows: [row],
    } = await this.db.query<EmailRow & { account_email: string }>(
      `SELECT p.*, lower(u.email::text) AS account_email
       FROM users u LEFT JOIN user_email_alert_settings p ON p.user_id=u.id
       WHERE u.id=$1 AND u.is_active`,
      [user],
    );
    if (!row) throw new NotFoundException('Không tìm thấy tài khoản.');
    const enabled =
      !!this.prefix && !!row.enabled && row.topic_arn === this.prefix + row.registration_id;
    const pendingEmail =
      enabled &&
      !!this.prefix &&
      !!row.verified_at &&
      !!row.pending_email &&
      !!row.pending_registration_id &&
      row.pending_topic_arn === this.prefix + row.pending_registration_id
        ? row.pending_email
        : null;
    return {
      available: !!this.prefix,
      accountEmail: row.account_email,
      email: row.email ?? row.account_email,
      enabled,
      status: enabled ? (row.verified_at ? 'VERIFIED' : 'PENDING') : 'OFF',
      confirmationSent: enabled && row.confirmation_sent,
      pendingEmail,
      pendingConfirmationSent: !!pendingEmail && !!row.pending_confirmation_sent,
    };
  }

  async set(user: string, input: EmailPreference): Promise<EmailSetting> {
    const prefix = this.prefix;
    if (input.enabled && !prefix)
      throw new ServiceUnavailableException('Kênh email chưa được cấu hình.');
    const requested = await this.db.transaction(async (client) => {
      const {
        rows: [account],
      } = await client.query<{ email: string }>(
        'SELECT email FROM users WHERE id=$1 AND is_active FOR UPDATE',
        [user],
      );
      if (!account) throw new NotFoundException('Không tìm thấy tài khoản.');
      if (!input.enabled) {
        await client.query(
          `UPDATE user_email_alert_settings SET enabled=false, verified_at=NULL, ${CLEAR_PENDING_SQL} WHERE user_id=$1`,
          [user],
        );
        return null;
      }
      if (!prefix) throw new ServiceUnavailableException('Kênh email chưa được cấu hình.');
      const email = (input.email?.trim() || account.email).toLowerCase();
      if (email.length > 254 || !isEmail(email, { allow_utf8_local_part: false })) {
        throw new BadRequestException('Email không hợp lệ.');
      }
      const {
        rows: [previous],
      } = await client.query<EmailRow>('SELECT * FROM user_email_alert_settings WHERE user_id=$1', [
        user,
      ]);
      const activeSame =
        previous?.enabled &&
        previous.email === email &&
        previous.topic_arn === prefix + previous.registration_id;

      if (activeSame && previous.verified_at) {
        if (previous.pending_email) {
          await client.query(
            `UPDATE user_email_alert_settings SET ${CLEAR_PENDING_SQL} WHERE user_id=$1`,
            [user],
          );
        }
        return null;
      }

      if (
        activeSame &&
        previous.confirmation_sent &&
        Date.now() - previous.requested_at.getTime() < PENDING_TIMEOUT_MS
      ) {
        return null;
      }

      // Preserve an already-verified email while a replacement address awaits SNS confirmation.
      if (
        !activeSame &&
        previous?.enabled &&
        previous.verified_at !== null &&
        previous.topic_arn === prefix + previous.registration_id
      ) {
        const pendingSame =
          !!previous.pending_registration_id &&
          previous.pending_email === email &&
          previous.pending_topic_arn === prefix + previous.pending_registration_id;
        if (
          pendingSame &&
          previous.pending_confirmation_sent &&
          previous.pending_requested_at &&
          Date.now() - previous.pending_requested_at.getTime() < PENDING_TIMEOUT_MS
        ) {
          return null;
        }
        const count = nextVerificationRequestCount(previous);
        const id =
          pendingSame && !previous.pending_confirmation_sent && previous.pending_registration_id
            ? previous.pending_registration_id
            : randomUUID();
        const topic = prefix + id;
        await client.query(
          `UPDATE user_email_alert_settings
           SET requested_at=clock_timestamp(),requests_today=$2,
               pending_email=$3,pending_registration_id=$4,pending_topic_arn=$5,
               pending_requested_at=clock_timestamp(),pending_confirmation_sent=false,pending_checked_at=NULL
           WHERE user_id=$1`,
          [user, count, email, id, topic],
        );
        return { id, email, topic, isPendingChange: true };
      }

      const count = nextVerificationRequestCount(previous);
      const id =
        activeSame && !previous.confirmation_sent ? previous.registration_id : randomUUID();
      const topic = prefix + id;
      await client.query(
        `INSERT INTO user_email_alert_settings(user_id,enabled,email,registration_id,topic_arn,requested_at,requests_today)
         VALUES($1,true,$2,$3,$4,clock_timestamp(),$5)
         ON CONFLICT(user_id) DO UPDATE SET enabled=true,email=$2,registration_id=$3,topic_arn=$4,
           requested_at=clock_timestamp(),requests_today=$5,confirmation_sent=false,verified_at=NULL,checked_at=NULL,
           ${CLEAR_PENDING_SQL}`,
        [user, email, id, topic, count],
      );
      return { id, email, topic, isPendingChange: false };
    });
    if (requested) {
      try {
        await this.sns.register(requested.topic, requested.email);
      } catch {
        throw new ServiceUnavailableException('Chưa gửi được thư xác nhận. Hãy thử lại sau.');
      }
      const sentColumn = requested.isPendingChange
        ? 'pending_confirmation_sent'
        : 'confirmation_sent';
      const idColumn = requested.isPendingChange ? 'pending_registration_id' : 'registration_id';
      await this.db.query(
        `UPDATE user_email_alert_settings SET ${sentColumn}=true WHERE user_id=$1 AND ${idColumn}=$2 AND enabled`,
        [user, requested.id],
      );
    }
    return this.get(user);
  }
}
