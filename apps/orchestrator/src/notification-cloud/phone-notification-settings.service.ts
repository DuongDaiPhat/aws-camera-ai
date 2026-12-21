import {
  BadRequestException,
  HttpException,
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import type { PoolClient } from 'pg';
import { ALERT_PHONE, INVALID_PHONE_MESSAGE, normalizePhoneE164Input } from '../common/phone';
import { DatabaseService } from '../database/database.service';
import { readNotificationConfig, vietnamMobile } from './notification-cloud.config';
import { PhoneOtpProvider } from './phone-otp.provider';

export { ALERT_PHONE };
type PhonePreference = { smsEnabled: boolean; callEnabled: boolean; phone?: string | null };
type PhoneSetting = {
  smsAvailable: boolean;
  callAvailable: boolean;
  otpAvailable: boolean;
  otpSent: boolean;
  smsEnabled: boolean;
  callEnabled: boolean;
  accountPhone: string | null;
  phone: string | null;
  status: 'OFF' | 'PENDING' | 'VERIFIED';
};
type PhoneRow = {
  phone: string;
  registration_id: string;
  requested_at: Date;
  requests_today: number;
  code_hash: string | null;
  code_attempts: number;
  verified_at: Date | null;
  otp_sent_at: Date | null;
  otp_verified_at: Date | null;
  sms_enabled: boolean;
  call_enabled: boolean;
};

const OTP_TTL_MS = 5 * 60_000;
const MAX_ATTEMPTS = 5;
const RATE_LIMIT = 'Đã vượt giới hạn xác minh. Vui lòng thử lại sau.';
const INVALID_OTP = 'Mã OTP không hợp lệ hoặc đã hết hạn.';
const phoneHash = (phone: string) => createHash('sha256').update(phone).digest('hex');

@Injectable()
export class PhoneNotificationSettingsService {
  private readonly callAvailable: boolean;
  private readonly otp: PhoneOtpProvider;
  private readonly dailyCap: number;

  constructor(
    private readonly db: DatabaseService,
    @Optional() config: ConfigService = new ConfigService(),
    @Optional() otp?: PhoneOtpProvider,
  ) {
    const settings = readNotificationConfig(config);
    this.callAvailable =
      settings.driver === 'sqs' &&
      settings.environment === 'staging' &&
      settings.voiceProvider === 'evoice' &&
      !!settings.evoiceTemplateId;
    this.otp = otp ?? new PhoneOtpProvider(config);
    this.dailyCap = Number(config.get<string>('PHONE_OTP_DAILY_CAP') ?? '30');
    if (!Number.isSafeInteger(this.dailyCap) || this.dailyCap < 1)
      throw new Error('Invalid PHONE_OTP_DAILY_CAP');
  }

  async get(user: string): Promise<PhoneSetting> {
    const {
      rows: [row],
    } = await this.db.query<PhoneRow & { account_phone: string | null }>(
      `SELECT p.*,u.phone_e164 AS account_phone FROM users u
       LEFT JOIN user_phone_alert_settings p ON p.user_id=u.id WHERE u.id=$1 AND u.is_active`,
      [user],
    );
    if (!row) throw new NotFoundException('Không tìm thấy tài khoản.');
    const activePhone = row.phone ?? row.account_phone;
    return {
      smsAvailable: false,
      callAvailable: this.callAvailable,
      otpAvailable: this.otp.enabled,
      otpSent:
        !!row.otp_sent_at &&
        !!row.code_hash &&
        Date.now() - row.requested_at.getTime() < OTP_TTL_MS,
      smsEnabled: !!row.sms_enabled,
      callEnabled: !!row.call_enabled,
      accountPhone: row.account_phone,
      phone: activePhone,
      status: row.otp_verified_at ? 'VERIFIED' : activePhone ? 'PENDING' : 'OFF',
    };
  }

  async set(user: string, input: PhonePreference): Promise<PhoneSetting> {
    await this.db.transaction(async (client) => {
      const {
        rows: [account],
      } = await client.query<{ phone_e164: string | null }>(
        'SELECT phone_e164 FROM users WHERE id=$1 AND is_active FOR UPDATE',
        [user],
      );
      if (!account) throw new NotFoundException('Không tìm thấy tài khoản.');

      const normalized = normalizePhoneE164Input(input.phone, null);
      if (normalized === null) {
        await client.query('DELETE FROM user_phone_alert_settings WHERE user_id=$1', [user]);
        if (account.phone_e164 !== null) {
          await client.query('UPDATE users SET phone_e164=NULL WHERE id=$1', [user]);
        }
        return;
      }

      const normalizedStr = typeof normalized === 'string' ? normalized : undefined;
      const phone = normalizedStr || account.phone_e164;
      if (normalizedStr && !ALERT_PHONE.test(normalizedStr)) {
        throw new BadRequestException(INVALID_PHONE_MESSAGE);
      }

      if (!phone) {
        await client.query('DELETE FROM user_phone_alert_settings WHERE user_id=$1', [user]);
        return;
      }

      if (input.callEnabled && !vietnamMobile.test(phone)) {
        throw new BadRequestException('Cuộc gọi cảnh báo cần số di động Việt Nam hợp lệ.');
      }

      await client.query(
        `INSERT INTO user_phone_alert_settings(user_id,sms_enabled,call_enabled,phone,registration_id,requested_at,code_hash,requests_today,verified_at)
         VALUES($1,$2,$3,$4,gen_random_uuid(),clock_timestamp(),NULL,1,NULL)
         ON CONFLICT(user_id) DO UPDATE SET
           sms_enabled=$2,call_enabled=$3,phone=$4,
           registration_id=CASE WHEN user_phone_alert_settings.phone<>$4
             OR user_phone_alert_settings.call_enabled<>$3 THEN gen_random_uuid()
             ELSE user_phone_alert_settings.registration_id END,
           verified_at=CASE WHEN user_phone_alert_settings.phone=$4 THEN user_phone_alert_settings.verified_at END,
           otp_verified_at=CASE WHEN user_phone_alert_settings.phone=$4 THEN user_phone_alert_settings.otp_verified_at END,
           code_hash=CASE WHEN user_phone_alert_settings.phone=$4 AND user_phone_alert_settings.call_enabled=$3 THEN user_phone_alert_settings.code_hash END,
           otp_sent_at=CASE WHEN user_phone_alert_settings.phone=$4 AND user_phone_alert_settings.call_enabled=$3 THEN user_phone_alert_settings.otp_sent_at END`,
        [user, !!input.smsEnabled, !!input.callEnabled, phone],
      );

      if (normalizedStr && normalizedStr !== account.phone_e164) {
        await client.query('UPDATE users SET phone_e164=$2 WHERE id=$1', [user, phone]);
      }
    });

    return this.get(user);
  }

  async requestOtp(user: string): Promise<PhoneSetting> {
    if (!this.otp.enabled) throw new ServiceUnavailableException('Dịch vụ gửi OTP chưa sẵn sàng.');
    const registration = randomUUID();
    const code = randomInt(0, 1_000_000).toString().padStart(6, '0');
    const phone = await this.db.transaction(async (client) => {
      const row = await this.lockRegistration(client, user);
      if (!row?.call_enabled || !vietnamMobile.test(row.phone))
        throw new BadRequestException('Hãy lưu số di động và bật nhận cuộc gọi trước.');
      if (row.otp_verified_at) return null;
      const limits = await this.limits(client, user, row.phone);
      if (
        limits.total >= this.dailyCap ||
        limits.user_count >= 5 ||
        limits.phone_count >= 5 ||
        limits.failures >= MAX_ATTEMPTS ||
        limits.recent
      )
        throw new HttpException(RATE_LIMIT, 429);
      await client.query(
        `INSERT INTO phone_alert_otp_requests(id,user_id,phone_hash) VALUES($1,$2,$3)`,
        [registration, user, phoneHash(row.phone)],
      );
      await client.query(
        `UPDATE user_phone_alert_settings SET registration_id=$2,requested_at=clock_timestamp(),
        code_hash=$3,code_attempts=0,otp_sent_at=NULL,verified_at=NULL,otp_verified_at=NULL WHERE user_id=$1`,
        [user, registration, this.otp.hash(user, registration, code)],
      );
      return row.phone;
    });
    if (phone) {
      try {
        await this.otp.send(phone, code, registration);
      } catch {
        await this.db.query(
          'UPDATE user_phone_alert_settings SET code_hash=NULL WHERE user_id=$1 AND registration_id=$2',
          [user, registration],
        );
        throw new ServiceUnavailableException('Không thể gửi OTP. Vui lòng thử lại sau.');
      }
      await this.db.query(
        `UPDATE user_phone_alert_settings SET otp_sent_at=clock_timestamp()
        WHERE user_id=$1 AND registration_id=$2 AND code_hash IS NOT NULL`,
        [user, registration],
      );
    }
    return this.get(user);
  }

  async verify(user: string, code: string): Promise<PhoneSetting> {
    if (!this.otp.enabled)
      throw new ServiceUnavailableException('Dịch vụ xác minh OTP chưa sẵn sàng.');
    const result = await this.db.transaction(async (client) => {
      const row = await this.lockRegistration(client, user);
      if (
        !row?.code_hash ||
        !row.otp_sent_at ||
        !row.call_enabled ||
        Date.now() - row.requested_at.getTime() >= OTP_TTL_MS
      )
        return 'invalid';
      if (row.code_attempts >= MAX_ATTEMPTS) return 'limited';
      const limits = await this.limits(client, user, row.phone);
      if (limits.failures >= MAX_ATTEMPTS) return 'limited';
      const expected = this.otp.hash(user, row.registration_id, code);
      if (
        !/^[0-9]{6}$/.test(code) ||
        !timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(row.code_hash, 'hex'))
      ) {
        await client.query(
          'UPDATE phone_alert_otp_requests SET failed_attempts=failed_attempts+1 WHERE id=$1',
          [row.registration_id],
        );
        await client.query(
          'UPDATE user_phone_alert_settings SET code_attempts=code_attempts+1 WHERE user_id=$1',
          [user],
        );
        return 'invalid';
      }
      await client.query(
        `UPDATE user_phone_alert_settings SET verified_at=clock_timestamp(),otp_verified_at=clock_timestamp(),
        code_hash=NULL,otp_sent_at=NULL WHERE user_id=$1`,
        [user],
      );
      return 'verified';
    });
    if (result === 'limited') throw new HttpException(RATE_LIMIT, 429);
    if (result === 'invalid') throw new BadRequestException(INVALID_OTP);
    return this.get(user);
  }

  private async lockRegistration(client: PoolClient, user: string): Promise<PhoneRow | undefined> {
    const account = await client.query(
      'SELECT id FROM users WHERE id=$1 AND is_active FOR UPDATE',
      [user],
    );
    if (!account.rows[0]) throw new NotFoundException('Không tìm thấy tài khoản.');
    const { rows } = await client.query<PhoneRow>(
      'SELECT * FROM user_phone_alert_settings WHERE user_id=$1 FOR UPDATE',
      [user],
    );
    return rows[0];
  }

  private async limits(client: PoolClient, user: string, phone: string) {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('phone-alert-otp',0))");
    const {
      rows: [limits],
    } = await client.query<{
      total: number;
      user_count: number;
      phone_count: number;
      failures: number;
      recent: boolean;
    }>(
      `SELECT count(*)::int AS total,count(*) FILTER (WHERE user_id=$1)::int AS user_count,
        count(*) FILTER (WHERE phone_hash=$2)::int AS phone_count,
        COALESCE(sum(failed_attempts) FILTER (WHERE user_id=$1 OR phone_hash=$2),0)::int AS failures,
        COALESCE(bool_or(requested_at>clock_timestamp()-interval '60 seconds') FILTER (WHERE user_id=$1 OR phone_hash=$2),false) AS recent
       FROM phone_alert_otp_requests WHERE requested_at>clock_timestamp()-interval '24 hours'`,
      [user, phoneHash(phone)],
    );
    return limits;
  }
}
