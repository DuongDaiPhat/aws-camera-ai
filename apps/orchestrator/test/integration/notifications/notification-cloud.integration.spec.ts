import { randomUUID } from 'node:crypto';
import { SQSServiceException } from '@aws-sdk/client-sqs';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ConfigService } from '@nestjs/config';
import { Pool } from 'pg';
import { GenericContainer, StartedTestContainer, Wait } from 'testcontainers';
import { DatabaseService } from '../../../src/database/database.service';
import { CloudQueueService } from '../../../src/cloud-queue/cloud-queue.service';
import { EventsRepository } from '../../../src/events/events.repository';
import { EscalationRepository } from '../../../src/escalation/escalation.repository';
import { EscalationEngineService } from '../../../src/escalation/escalation-engine.service';
import { EscalationRulesRepository } from '../../../src/escalation-rules/escalation-rules.repository';
import { NotificationCloudService } from '../../../src/notification-cloud/notification-cloud.service';
import { EvoiceResultsService } from '../../../src/notification-cloud/evoice-results.service';
import { EvoiceResultsProvider } from '../../../src/notification-cloud/evoice-results.provider';
import { EmailNotificationSettingsService } from '../../../src/notification-cloud/email-notification-settings.service';
import { PhoneNotificationSettingsService } from '../../../src/notification-cloud/phone-notification-settings.service';
import { PhoneOtpProvider } from '../../../src/notification-cloud/phone-otp.provider';
import { AccountService } from '../../../src/household/account.service';
import type { IStorageService } from '../../../src/storage/storage.interface';
import type {
  ClaimRequest,
  OutcomeEnvelope,
} from '../../../src/notification-cloud/notification-cloud.types';
import type { NotificationJob } from '../../../src/cloud-queue/queue-contract';

jest.setTimeout(180000);

describe('cloud notifications in PostgreSQL', () => {
  let container: StartedTestContainer | undefined;
  let fixtureAdmin: Pool | undefined;
  let pool: Pool;
  let db: DatabaseService;
  const fixtureName = 'notification_test_' + randomUUID().replace(/-/g, '');
  const owner = randomUUID();
  const device = randomUUID();
  const camera = randomUUID();
  const contact = randomUUID();
  const alternateContact = randomUUID();
  const foreignUser = randomUUID();
  const topic = 'arn:aws:sns:ap-southeast-1:123456789012:camerai-dev-notification';
  const phone = '+15550100234';

  beforeAll(async () => {
    const fixtureUrl = process.env.CAMERAI_NOTIFICATION_TEST_DATABASE_URL;
    if (fixtureUrl) {
      const url = new URL(fixtureUrl);
      fixtureAdmin = new Pool({ connectionString: fixtureUrl });
      await fixtureAdmin.query(`CREATE DATABASE ${fixtureName}`);
      url.pathname = '/' + fixtureName;
      pool = new Pool({ connectionString: url.toString() });
    } else {
      container = await new GenericContainer('postgres:16-alpine')
        .withEnvironment({ POSTGRES_USER: 'test', POSTGRES_PASSWORD: 'test', POSTGRES_DB: 'test' })
        .withExposedPorts(5432)
        .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
        .start();
      pool = new Pool({
        host: container.getHost(),
        port: container.getMappedPort(5432),
        user: 'test',
        password: 'test',
        database: 'test',
      });
    }
    db = new DatabaseService(pool);
    const migrations = resolve(__dirname, '../../../../../db/migrations');
    for (const file of readdirSync(migrations)
      .filter((name) => name.endsWith('.sql'))
      .sort()) {
      await pool.query(readFileSync(resolve(migrations, file), 'utf8'));
    }
    await pool.query(
      `INSERT INTO users(id,email,password_hash,full_name,role,phone_e164)
       VALUES ($1,'owner@example.test','hash','Owner','ADMIN',$3),
              ($2,'foreign@example.test','hash','Other owner','ADMIN',$3)`,
      [owner, foreignUser, phone],
    );
    await pool.query("INSERT INTO devices(id,owner_user_id,name) VALUES ($1,$2,'Fixture')", [
      device,
      owner,
    ]);
    await pool.query(
      "INSERT INTO cameras(id,device_id,name,slug,rtsp_url) VALUES ($1,$2,'Fixture','fixture','rtsp://example.test/fixture')",
      [camera, device],
    );
    await pool.query(
      `INSERT INTO emergency_contacts(id,owner_user_id,name,phone_e164,is_verified,priority_order)
       VALUES ($1,$2,'Fixture contact',$3,true,1),
              ($4,$2,'Alternate contact',$3,true,2)`,
      [contact, owner, phone, alternateContact],
    );
  });

  beforeEach(async () => {
    await pool.query(
      'TRUNCATE events, cloud_notification_routes, user_email_alert_settings, user_phone_alert_settings, phone_alert_otp_requests CASCADE',
    );
    await pool.query('UPDATE users SET phone_e164=$1 WHERE id IN ($2,$3)', [
      phone,
      owner,
      foreignUser,
    ]);
    await pool.query("UPDATE cloud_transport_mode SET mode='bullmq', notification_driver='sqs'");
  });

  it('lets a user opt in to their account email, confirm, and turn it off', async () => {
    const register = jest.fn().mockResolvedValue(undefined);
    const confirmed = jest.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
    const settings = new EmailNotificationSettingsService(
      new ConfigService({
        APP_ENV: 'dev',
        AWS_REGION: 'ap-southeast-1',
        NOTIFICATION_DRIVER: 'sqs',
        SNS_EMAIL_TOPIC_PREFIX_ARN:
          'arn:aws:sns:ap-southeast-1:123456789012:argusai-dev-incident-email-user-',
      }),
      db,
      { register, confirmed },
    );
    expect(await settings.get(owner)).toMatchObject({ enabled: false, status: 'OFF' });
    expect(await settings.set(owner, { enabled: true })).toMatchObject({
      enabled: true,
      email: 'owner@example.test',
      status: 'PENDING',
    });
    expect(register).toHaveBeenCalledTimes(1);
    await settings.verifyPending();
    expect(await settings.get(owner)).toMatchObject({ status: 'PENDING' });
    await pool.query(
      "UPDATE user_email_alert_settings SET checked_at=now()-interval '16 seconds' WHERE user_id=$1",
      [owner],
    );
    await settings.verifyPending();
    expect(await settings.get(owner)).toMatchObject({ status: 'VERIFIED' });
    expect(await settings.set(owner, { enabled: false })).toMatchObject({
      enabled: false,
      status: 'OFF',
    });
  });

  const personalEmailConfig = {
    AWS_REGION: 'ap-southeast-1',
    SNS_EMAIL_TOPIC_PREFIX_ARN:
      'arn:aws:sns:ap-southeast-1:123456789012:argusai-dev-incident-email-user-',
  };
  const accountConfig = (settings: Record<string, string>) =>
    new ConfigService({
      APP_ENV: 'dev',
      NOTIFICATION_DRIVER: 'sqs',
      ...settings,
    });

  async function createPersonalIntents(
    cloud: NotificationCloudService,
    channel: NotificationJob['channel'],
  ) {
    const eventId = randomUUID();
    await pool.query(
      `INSERT INTO events(id,camera_id,event_type,status,priority,detected_at)
      VALUES ($1,$2,'FIRE_SMOKE_DETECTED','NOTIFIED','P0',clock_timestamp())`,
      [eventId, camera],
    );
    const repo = new EscalationRepository(pool, cloud);
    await db.transaction((client) =>
      repo.createNotificationIntents(client, {
        eventId,
        channel,
        status: 'PENDING',
        escalationLevel: 0,
      }),
    );
    const { rows } = await pool.query<{
      id: string;
      recipient_user_id: string;
      envelope: { payload: { expectedEventVersion: number } };
    }>(
      `SELECT n.id,n.recipient_user_id,j.envelope FROM notifications n
       JOIN cloud_jobs j ON j.id=n.id WHERE n.event_id=$1`,
      [eventId],
    );
    return rows.map((row) => ({
      id: row.id,
      recipient: row.recipient_user_id,
      request: {
        schemaVersion: 1 as const,
        claimId: randomUUID(),
        eventId,
        expectedEventVersion: row.envelope.payload.expectedEventVersion,
      },
    }));
  }

  function personalOtpSettings(overrides: Record<string, string> = {}) {
    const config = new ConfigService({
      ESMS_OTP_ENABLED: 'true',
      ESMS_OTP_API_KEY: 'test-key',
      ESMS_OTP_SECRET_KEY: 'test-secret',
      ESMS_OTP_BRANDNAME: 'Test',
      ESMS_OTP_TEMPLATE: '{OTP} test code',
      PHONE_OTP_HMAC_SECRET: 'test-only-hmac-key-at-least-32-characters',
      ...overrides,
    });
    const provider = new PhoneOtpProvider(config);
    const send = jest.spyOn(provider, 'send').mockResolvedValue(undefined);
    const settings = new PhoneNotificationSettingsService(db, config, provider);
    return { settings, send };
  }

  async function registerPhone(user: string, number: string, config: Record<string, string> = {}) {
    const { settings, send } = personalOtpSettings(config);
    await settings.set(user, { phone: number, callEnabled: true, smsEnabled: false });
    await settings.requestOtp(user);
    const code = send.mock.calls[0][1];
    return settings.verify(user, code);
  }

  it('saves contact phone number and syncs to account phone', async () => {
    const settings = new PhoneNotificationSettingsService(db);
    const alternatePhone = '+84901234567';
    expect(await settings.get(owner)).toMatchObject({
      accountPhone: phone,
      callAvailable: false,
      smsAvailable: false,
      status: 'PENDING',
    });
    const updated = await settings.set(owner, {
      callEnabled: true,
      smsEnabled: false,
      phone: alternatePhone,
    });
    expect(updated).toMatchObject({
      phone: alternatePhone,
      status: 'PENDING',
      callEnabled: true,
      smsEnabled: false,
    });
    await expect(settings.verify(owner, '123456')).rejects.toThrow();
    await settings.set(owner, { callEnabled: false, smsEnabled: false });
    expect(await settings.get(owner)).toMatchObject({
      phone: alternatePhone,
      callEnabled: false,
      smsEnabled: false,
    });

    await pool.query('UPDATE users SET phone_e164=NULL WHERE id=$1', [owner]);
    expect(await settings.set(owner, { callEnabled: false, smsEnabled: false })).toMatchObject({
      accountPhone: null,
      phone: null,
      callEnabled: false,
      smsEnabled: false,
      status: 'OFF',
    });
    await settings.set(owner, { callEnabled: false, smsEnabled: false, phone: alternatePhone });
    expect(
      await settings.set(owner, { callEnabled: false, smsEnabled: false, phone: null }),
    ).toMatchObject({
      accountPhone: null,
      phone: null,
      callEnabled: false,
      smsEnabled: false,
      status: 'OFF',
    });

    const accountService = new AccountService(db, new ConfigService({}));
    await accountService.profile(owner, { fullName: 'Owner', phone: alternatePhone });
    expect(await settings.get(owner)).toMatchObject({
      accountPhone: alternatePhone,
      phone: alternatePhone,
      status: 'PENDING',
    });
    await accountService.profile(owner, { fullName: 'Owner' });
    expect(await settings.get(owner)).toMatchObject({
      accountPhone: null,
      phone: null,
      status: 'OFF',
    });
    await pool.query('UPDATE users SET phone_e164=$2 WHERE id=$1', [owner, phone]);
  });

  it('requires the actual OTP, persists attempts and invalidates verification on number change', async () => {
    const { settings, send } = personalOtpSettings();
    const number = '+84901234567';
    expect(
      await settings.set(owner, { phone: number, callEnabled: true, smsEnabled: false }),
    ).toMatchObject({ status: 'PENDING', otpSent: false });
    expect(await settings.requestOtp(owner)).toMatchObject({ status: 'PENDING', otpSent: true });
    const code = send.mock.calls[0][1];
    await expect(settings.requestOtp(owner)).rejects.toMatchObject({ status: 429 });
    await expect(
      settings.verify(owner, code === '111111' ? '222222' : '111111'),
    ).rejects.toMatchObject({ status: 400 });
    expect(
      (
        await pool.query('SELECT failed_attempts FROM phone_alert_otp_requests WHERE user_id=$1', [
          owner,
        ])
      ).rows[0].failed_attempts,
    ).toBe(1);
    expect(await settings.verify(owner, code)).toMatchObject({
      status: 'VERIFIED',
      otpSent: false,
    });
    await expect(settings.verify(owner, code)).rejects.toMatchObject({ status: 400 });
    await settings.set(owner, { phone: '+84901234568', callEnabled: true, smsEnabled: false });
    expect(await settings.get(owner)).toMatchObject({ status: 'PENDING' });
    await pool.query(
      "UPDATE phone_alert_otp_requests SET requested_at=clock_timestamp()-interval '61 seconds'",
    );
    await settings.requestOtp(owner);
    const next = send.mock.calls[1][1];
    await pool.query(
      "UPDATE user_phone_alert_settings SET requested_at=clock_timestamp()-interval '6 minutes' WHERE user_id=$1",
      [owner],
    );
    await expect(settings.verify(owner, next)).rejects.toMatchObject({ status: 400 });
  });

  it('routes a confirmed alternate email and rejects an older job after switching addresses', async () => {
    const register = jest.fn().mockResolvedValue(undefined);
    const confirmed = jest.fn().mockResolvedValue(true);
    const settings = new EmailNotificationSettingsService(accountConfig(personalEmailConfig), db, {
      register,
      confirmed,
    });
    const cloud = service(personalEmailConfig);
    await settings.set(owner, { enabled: true, email: 'ALT@example.test' });
    await settings.verifyPending();
    expect(await settings.get(owner)).toMatchObject({
      status: 'VERIFIED',
      email: 'alt@example.test',
    });
    await settings.set(owner, { enabled: true, email: 'alt@example.test' });
    expect(register).toHaveBeenCalledTimes(1);
    const [current] = await createPersonalIntents(cloud, 'SNS_EMAIL');
    expect((await claimAttempt(cloud, current)).delivery).toMatchObject({
      destination: 'alt@example.test',
      topicArn: register.mock.calls[0][0],
    });
    const [old] = await createPersonalIntents(cloud, 'SNS_EMAIL');
    await pool.query(
      "UPDATE user_email_alert_settings SET requested_at=now()-interval '61 seconds' WHERE user_id=$1",
      [owner],
    );
    await settings.set(owner, { enabled: true, email: 'new@example.test' });
    // Before the new email is confirmed, alerts continue going to alt@example.test
    expect(await settings.get(owner)).toMatchObject({
      status: 'VERIFIED',
      email: 'alt@example.test',
      pendingEmail: 'new@example.test',
      pendingConfirmationSent: true,
    });
    await pool.query(
      "UPDATE cloud_notification_attempts SET claimed_at=now()-interval '2 hours', lease_until=now()-interval '1 hour'",
    );
    const [duringPending] = await createPersonalIntents(cloud, 'SNS_EMAIL');
    expect((await claimAttempt(cloud, duringPending)).delivery).toMatchObject({
      destination: 'alt@example.test',
      topicArn: register.mock.calls[0][0],
    });

    await settings.verifyPending();
    expect(await settings.get(owner)).toMatchObject({
      status: 'VERIFIED',
      email: 'new@example.test',
      pendingEmail: null,
      pendingConfirmationSent: false,
    });
    expect(register.mock.calls[1][0]).not.toEqual(register.mock.calls[0][0]);
    const blocked = await claimAttempt(cloud, old);
    expect(blocked).toMatchObject({ mode: 'DRY_RUN', reason: 'BLOCKED_PROVIDER' });
    expect(blocked.delivery).not.toHaveProperty('destination');
  });

  it.each(['revert', 'disable'] as const)(
    'PDA-PREF-07: ignores confirmation in flight after %s',
    async (action) => {
      const register = jest.fn().mockResolvedValue(undefined);
      const confirmed = jest.fn().mockResolvedValueOnce(true);
      const settings = new EmailNotificationSettingsService(
        accountConfig(personalEmailConfig),
        db,
        {
          register,
          confirmed,
        },
      );
      const activeEmail = 'active@example.test';
      const pendingEmail = 'pending@example.test';

      await settings.set(owner, { enabled: true, email: activeEmail });
      await settings.verifyPending();
      await pool.query(
        "UPDATE user_email_alert_settings SET requested_at=now()-interval '61 seconds' WHERE user_id=$1",
        [owner],
      );
      await settings.set(owner, { enabled: true, email: pendingEmail });
      expect(await settings.get(owner)).toMatchObject({ email: activeEmail, pendingEmail });

      confirmed.mockImplementationOnce(async () => {
        await settings.set(owner, { enabled: action === 'revert', email: activeEmail });
        return true;
      });
      await settings.verifyPending();

      expect(confirmed).toHaveBeenLastCalledWith(register.mock.calls[1][0], pendingEmail);
      expect(await settings.get(owner)).toMatchObject({
        enabled: action === 'revert',
        email: activeEmail,
        pendingEmail: null,
        pendingConfirmationSent: false,
        status: action === 'revert' ? 'VERIFIED' : 'OFF',
      });
      expect(register).toHaveBeenCalledTimes(2);
    },
  );

  it('PDA-PREF-10: does not promote an expired pending email even if SNS would confirm it', async () => {
    const confirmed = jest.fn().mockResolvedValue(true);
    const register = jest.fn().mockResolvedValue(undefined);
    const settings = new EmailNotificationSettingsService(accountConfig(personalEmailConfig), db, {
      register,
      confirmed,
    });
    await settings.set(owner, { enabled: true, email: 'active@example.test' });
    await settings.verifyPending();
    await pool.query(
      "UPDATE user_email_alert_settings SET requested_at=now()-interval '61 seconds' WHERE user_id=$1",
      [owner],
    );
    await settings.set(owner, { enabled: true, email: 'pending@example.test' });
    await pool.query(
      `UPDATE user_email_alert_settings
       SET pending_requested_at=clock_timestamp()-interval '3 days',
           requested_at=now()-interval '61 seconds' WHERE user_id=$1`,
      [owner],
    );

    confirmed.mockClear();
    await settings.verifyPending();

    expect(confirmed).not.toHaveBeenCalled();
    expect(await settings.get(owner)).toMatchObject({
      email: 'active@example.test',
      status: 'VERIFIED',
    });

    await settings.set(owner, { enabled: true, email: 'pending@example.test' });
    expect(register).toHaveBeenCalledTimes(3);
    expect(register.mock.calls[2][0]).not.toBe(register.mock.calls[1][0]);
  });

  it('PDA-PREF-11: repeats a live registration without sending a duplicate confirmation', async () => {
    const register = jest.fn().mockResolvedValue(undefined);
    const settings = new EmailNotificationSettingsService(accountConfig(personalEmailConfig), db, {
      register,
      confirmed: jest.fn().mockResolvedValue(true),
    });
    expect(await settings.get(owner)).toMatchObject({
      email: 'owner@example.test',
      status: 'OFF',
    });
    const first = await settings.set(owner, { enabled: true });
    expect(first.status).toBe('PENDING');
    expect(await settings.set(owner, { enabled: true })).toEqual(first);
    expect(register).toHaveBeenCalledTimes(1);

    await settings.verifyPending();
    await pool.query(
      "UPDATE user_email_alert_settings SET requested_at=now()-interval '61 seconds' WHERE user_id=$1",
      [owner],
    );
    const replacement = { enabled: true, email: 'pending@example.test' };
    const pending = await settings.set(owner, replacement);
    expect(pending).toMatchObject({ email: 'owner@example.test', pendingEmail: replacement.email });
    expect(await settings.set(owner, replacement)).toEqual(pending);
    expect(register).toHaveBeenCalledTimes(2);
  });

  it('PDA-PREF-12: retries rejected SNS registration with the same pending topic', async () => {
    const register = jest.fn().mockResolvedValue(undefined);
    const settings = new EmailNotificationSettingsService(accountConfig(personalEmailConfig), db, {
      register,
      confirmed: jest.fn().mockResolvedValue(true),
    });
    await settings.set(owner, { enabled: true, email: 'active@example.test' });
    await settings.verifyPending();
    const allowRetry = () =>
      pool.query(
        "UPDATE user_email_alert_settings SET requested_at=now()-interval '61 seconds' WHERE user_id=$1",
        [owner],
      );
    await allowRetry();
    const replacement = { enabled: true, email: 'pending@example.test' };
    register.mockRejectedValueOnce(new Error('Temporary SNS failure'));
    await expect(settings.set(owner, replacement)).rejects.toMatchObject({ status: 503 });
    expect(await settings.get(owner)).toMatchObject({
      email: 'active@example.test',
      pendingEmail: replacement.email,
      pendingConfirmationSent: false,
    });

    await allowRetry();
    expect(await settings.set(owner, replacement)).toMatchObject({ pendingConfirmationSent: true });
    expect(register).toHaveBeenCalledTimes(3);
    expect(register.mock.calls[2]).toEqual(register.mock.calls[1]);
  });

  afterAll(async () => {
    await pool?.end();
    if (fixtureAdmin) {
      await fixtureAdmin.query(`DROP DATABASE IF EXISTS ${fixtureName}`);
      await fixtureAdmin.end();
    }
    await container?.stop();
  });

  it.each(['FIRE_SMOKE_DETECTED', 'FALL_DETECTED', 'RESTRICTED_ZONE', 'UNKNOWN_PERSON'] as const)(
    'creates an email rule job for a qualified %s event',
    async (eventType) => {
      const eventId = randomUUID();
      const detectedAt = new Date();
      await pool.query(
        `INSERT INTO events(id,camera_id,event_type,status,priority,detected_at)
       VALUES ($1,$2,$3,'DETECTED','P3',$4)`,
        [eventId, camera, eventType, detectedAt],
      );
      const engine = new EscalationEngineService(
        new EscalationRepository(pool, service()),
        new EscalationRulesRepository(pool),
      );
      const decision = await engine.evaluateAndTransition(eventId, {
        eventType,
        detectedAt,
        confidence: 0.99,
      });
      expect(decision.status).toBe('NOTIFIED');
      const { rows } = await pool.query(
        `SELECT j.envelope,n.recipient_user_id FROM cloud_jobs j
       JOIN notifications n ON n.id=j.id
       WHERE j.event_id=$1 AND j.kind='notification.job' AND n.channel='SNS_EMAIL'`,
        [eventId],
      );
      expect(rows).toHaveLength(1);
      expect(rows[0].recipient_user_id).toBe(owner);
      expect(rows[0].envelope.payload).toMatchObject({
        notificationId: expect.any(String),
        eventId,
        ownerScopeId: owner,
        expectedEventVersion: decision.version,
        channel: 'SNS_EMAIL',
      });
    },
  );

  it('upgrades email rule channels once without changing other channels or thresholds', async () => {
    const client = await pool.connect();
    const migration = readFileSync(
      resolve(__dirname, '../../../../../db/migrations/0025_notification_email_rules.sql'),
      'utf8',
    );
    const riskTypes = ['FIRE_SMOKE_DETECTED', 'FALL_DETECTED', 'RESTRICTED_ZONE', 'UNKNOWN_PERSON'];
    const snapshot = `SELECT event_type,notify_channels,escalate_channels,t_low,t_high,
      t_wait_seconds,version,updated_at FROM escalation_rules ORDER BY event_type`;
    try {
      await client.query(
        'CREATE TEMP TABLE escalation_rules (LIKE public.escalation_rules INCLUDING ALL)',
      );
      await client.query(
        'INSERT INTO pg_temp.escalation_rules SELECT * FROM public.escalation_rules',
      );
      await client.query(
        `UPDATE pg_temp.escalation_rules SET version=10,
         notify_channels=CASE WHEN event_type='FIRE_SMOKE_DETECTED'
           THEN '["TELEGRAM","SNS_SMS"]'::jsonb ELSE '["TELEGRAM"]'::jsonb END
         WHERE event_type=ANY($1::event_type[])`,
        [riskTypes],
      );
      const before = (await client.query(snapshot)).rows;
      await client.query(migration);
      const after = (await client.query(snapshot)).rows;
      for (const [index, row] of after.entries()) {
        const previous = before[index];
        if (riskTypes.includes(row.event_type)) {
          expect(row.notify_channels).toEqual([...previous.notify_channels, 'SNS_EMAIL']);
          expect(row.version).toBe(11);
          expect(row.escalate_channels).toEqual(previous.escalate_channels);
          expect([row.t_low, row.t_high, row.t_wait_seconds]).toEqual([
            previous.t_low,
            previous.t_high,
            previous.t_wait_seconds,
          ]);
        } else {
          expect(row).toEqual(previous);
        }
      }
      await client.query(migration);
      expect((await client.query(snapshot)).rows).toEqual(after);
    } finally {
      await client.query('DROP TABLE IF EXISTS pg_temp.escalation_rules');
      client.release();
    }
  });

  it('returns detailed Vietnamese incident content for a verified REAL email claim', async () => {
    await allow();
    const cloud = service();
    const job = await createJob(cloud);
    await pool.query(
      `UPDATE events SET event_type='RESTRICTED_ZONE',priority='P1',
       detected_at='2026-11-22T09:38:00Z',zone_name='nguy hiểm',confidence=0.93 WHERE id=$1`,
      [job.request.eventId],
    );
    const granted = await claimAttempt(cloud, job);
    expect(granted.delivery.subject).toContain('Xâm nhập vùng cấm');
    expect(granted.delivery.message).toContain('Fixture');
    expect(granted.delivery.message).toContain('nguy hiểm');
    expect(granted.delivery.message).toContain('22/11/2026');
    expect(granted.delivery.message).toContain('93%');
    expect(granted.delivery.message).toContain(job.request.eventId);
    expect(granted.delivery.message).not.toContain('A new incident needs review');
  });

  it('signs only the current event snapshot in the configured private storage', async () => {
    await allow();
    const getPresignedUrl = jest.fn(async (key: string, ttl = 900) => ({
      url: `https://evidence.example.test/${key}`,
      expiresAt: new Date(Date.now() + ttl * 1000),
    }));
    const cloud = service(
      { STORAGE_PROVIDER: 's3', S3_BUCKET: 'private-test' },
      { getPresignedUrl },
    );
    const job = await createJob(cloud);
    const other = await createJob(cloud);
    await pool.query(
      `INSERT INTO event_media(event_id,media_type,storage_provider,bucket,object_key,content_type,expires_at)
       VALUES ($1,'SNAPSHOT','S3','private-test','current.jpg','image/jpeg',clock_timestamp()+interval '2 minutes'),
       ($1,'THUMBNAIL','S3','private-test','thumb.jpg','image/jpeg',NULL),
       ($1,'SNAPSHOT','S3','private-test','expired.jpg','image/jpeg',clock_timestamp()-interval '1 minute'),
       ($1,'SNAPSHOT','S3','other-bucket','wrong-bucket.jpg','image/jpeg',NULL),
       ($1,'SNAPSHOT','MINIO','private-test','wrong-provider.jpg','image/jpeg',NULL),
       ($2,'SNAPSHOT','S3','private-test','other-event.jpg','image/jpeg',NULL)`,
      [job.request.eventId, other.request.eventId],
    );
    const granted = await claimAttempt(cloud, job);
    expect(granted.delivery.message).toContain('https://evidence.example.test/current.jpg');
    for (const excluded of [
      'thumb.jpg',
      'expired.jpg',
      'wrong-bucket.jpg',
      'wrong-provider.jpg',
      'other-event.jpg',
    ]) {
      expect(granted.delivery.message).not.toContain(excluded);
    }
    expect(getPresignedUrl).toHaveBeenCalledWith('current.jpg', expect.any(Number));
    const ttl = getPresignedUrl.mock.calls[0][1];
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(120);
    const persisted = (
      await pool.query('SELECT envelope,cached_result FROM cloud_jobs WHERE id=$1', [job.id])
    ).rows[0];
    expect(JSON.stringify(persisted)).not.toContain('evidence.example.test');
  });

  it('does not substitute a person observation score for incident AI confidence', async () => {
    await allow();
    const cloud = service();
    const job = await createJob(cloud);
    await pool.query('UPDATE events SET confidence=NULL,detection_confidence=0.99 WHERE id=$1', [
      job.request.eventId,
    ]);
    const granted = await claimAttempt(cloud, job);
    expect(granted.delivery.message).toContain('Độ tin cậy nhận diện: Chưa xác định');
    expect(granted.delivery.message).not.toContain('99%');
  });

  it.each(['dry', 'blocked', 'foreign-owner'] as const)(
    'does not expose incident content or sign evidence for %s claims',
    async (mode) => {
      if (mode !== 'blocked') await allow();
      const getPresignedUrl = jest.fn();
      const cloud = service({ SENDER_DRY_RUN: String(mode === 'dry') }, { getPresignedUrl });
      const job = await createJob(cloud);
      if (mode === 'foreign-owner')
        await pool.query(
          "UPDATE cloud_jobs SET owner_user_id=$2::uuid,envelope=jsonb_set(envelope,'{payload,ownerScopeId}',to_jsonb($2::text)) WHERE id=$1",
          [job.id, foreignUser],
        );
      const response = await cloud.claim(job.id, job.request);
      expect(JSON.stringify(response)).not.toContain('Fixture');
      expect(getPresignedUrl).not.toHaveBeenCalled();
    },
  );

  function service(
    overrides: Record<string, string> = {},
    storage?: Pick<IStorageService, 'getPresignedUrl'>,
  ) {
    return new NotificationCloudService(
      new ConfigService({
        NOTIFICATION_DRIVER: 'sqs',
        APP_ENV: 'dev',
        SENDER_DRY_RUN: 'false',
        SNS_TOPIC_ARN: topic,
        ...overrides,
      }),
      db,
      storage,
    );
  }

  async function allow(
    channel: NotificationJob['channel'] = 'SNS_EMAIL',
    recipientRef = `user:${owner}`,
    destination = channel === 'SNS_EMAIL' ? 'owner@example.test' : phone,
  ) {
    await pool.query(
      `INSERT INTO cloud_notification_routes(owner_user_id,recipient_ref,channel,destination,
        topic_arn,enabled,verified_at)
       VALUES ($1,$2,$3,$4,$5,true,clock_timestamp())`,
      [owner, recipientRef, channel, destination, channel === 'SNS_EMAIL' ? topic : null],
    );
  }

  async function intent(
    cloud = service(),
    channel: NotificationJob['channel'] | 'TELEGRAM' = 'SNS_EMAIL',
    emergencyContactId?: string,
    recipientUserId?: string,
    eventCameraId: string | null = camera,
  ) {
    const eventId = randomUUID();
    const request: ClaimRequest = {
      schemaVersion: 1,
      claimId: randomUUID(),
      eventId,
      expectedEventVersion: 1,
    };
    const repo = new EscalationRepository(pool, cloud);
    const create = () =>
      db.transaction(async (client) => {
        await client.query(
          `INSERT INTO events(id,camera_id,event_type,status,priority,detected_at)
         VALUES ($1,$2,'PERSON_DETECTED','NOTIFIED','P1',clock_timestamp())`,
          [eventId, eventCameraId],
        );
        return repo.createNotificationIntent(client, {
          eventId,
          channel,
          status: 'PENDING',
          escalationLevel: 0,
          emergencyContactId,
          recipientUserId,
        });
      });
    return { request, create };
  }

  async function createJob(
    cloud = service(),
    channel: NotificationJob['channel'] = 'SNS_EMAIL',
    emergencyContactId?: string,
    recipientUserId?: string,
    eventCameraId: string | null = camera,
  ) {
    const { request, create } = await intent(
      cloud,
      channel,
      emergencyContactId,
      recipientUserId,
      eventCameraId,
    );
    return { id: await create(), request };
  }

  async function claimAttempt(
    cloud: NotificationCloudService,
    job: Awaited<ReturnType<typeof createJob>>,
  ) {
    const response = await cloud.claim(job.id, job.request);
    if (response.disposition !== 'CLAIMED') throw new Error(`Unexpected claim ${response.reason}`);
    return response;
  }

  function outcome(
    id: string,
    eventId: string,
    attemptId: string,
    overrides: Partial<OutcomeEnvelope['payload']> = {},
  ): OutcomeEnvelope {
    const outcomeId = overrides.outcomeId ?? randomUUID();
    return {
      schemaVersion: 1,
      type: 'notification.outcome',
      messageId: outcomeId,
      correlationId: eventId,
      occurredAt: '2026-11-21T09:12:00.000Z',
      payload: {
        outcomeId,
        notificationId: id,
        eventId,
        ownerScopeId: owner,
        attemptId,
        status: 'DRY_RUN',
        providerCalled: false,
        providerId: null,
        reason: null,
        ...overrides,
      },
    };
  }

  async function state(id: string) {
    return (
      await pool.query(
        'SELECT status, error_code, provider_message_id, sent_at, failed_at FROM notifications WHERE id=$1',
        [id],
      )
    ).rows[0];
  }

  function rejectedSend(attempts = 1) {
    return new SQSServiceException({
      name: 'AccessDeniedException',
      $fault: 'client',
      $metadata: { httpStatusCode: 403, attempts },
    });
  }

  function dispatchFixture(cloud: NotificationCloudService) {
    const queues = new CloudQueueService(
      new ConfigService({
        FACE_JOB_TRANSPORT: 'bullmq',
        NOTIFICATION_DRIVER: 'sqs',
        AWS_REGION: 'ap-southeast-1',
        APPLICATION_RESULTS_CONSUMER_ENABLED: 'true',
        NOTIFICATION_JOBS_QUEUE_URL: 'https://sqs.ap-southeast-1.amazonaws.com/123456789012/jobs',
        APPLICATION_RESULTS_QUEUE_URL:
          'https://sqs.ap-southeast-1.amazonaws.com/123456789012/results',
      }),
      db,
      {} as never,
      {} as never,
      {} as never,
      cloud,
    );
    const send = jest.fn().mockRejectedValue(rejectedSend());
    Object.assign(queues, { sqs: { send } });
    return {
      queues,
      send,
      async exhaust(id: string) {
        for (let attempt = 1; attempt <= 5; attempt++) {
          await pool.query('UPDATE cloud_jobs SET available_at=now() WHERE id=$1', [id]);
          await queues.dispatchOne();
          if (attempt < 5)
            expect(await state(id)).toMatchObject({ status: 'PENDING', error_code: null });
        }
        const { rows } = await pool.query('SELECT status, attempts FROM cloud_jobs WHERE id=$1', [
          id,
        ]);
        expect(rows).toEqual([{ status: 'FAILED', attempts: 5 }]);
        await pool.query('UPDATE cloud_jobs SET available_at=now() WHERE id=$1', [id]);
        await queues.dispatchOne();
        expect(send).toHaveBeenCalledTimes(5);
      },
    };
  }

  it('marks the notification failed after five verified SQS rejections', async () => {
    const cloud = service();
    const job = await createJob(cloud);
    await dispatchFixture(cloud).exhaust(job.id);
    expect(await state(job.id)).toMatchObject({
      status: 'FAILED',
      error_code: 'SQS_SEND_REJECTED',
      failed_at: expect.any(Date),
    });
  });

  it.each([
    ['network timeout', new Error('network timeout')],
    ['SDK retries before a rejection', rejectedSend(2)],
  ])(
    'keeps an ambiguous dispatch visible after %s and accepts a late outcome',
    async (_label, firstError) => {
      await allow();
      const cloud = service();
      const job = await createJob(cloud);
      const dispatch = dispatchFixture(cloud);
      dispatch.send.mockRejectedValueOnce(firstError);
      await dispatch.exhaust(job.id);
      expect(await state(job.id)).toMatchObject({
        status: 'PENDING',
        error_code: 'UNCERTAIN',
        failed_at: null,
      });
      const grant = await claimAttempt(cloud, job);
      const result = outcome(job.id, job.request.eventId, grant.attemptId, {
        status: 'PROVIDER_ACCEPTED',
        providerCalled: true,
        providerId: 'late-provider-result',
      });
      await cloud.cacheResult(job.id, result);
      await cloud.applyResult(result);
      expect(await state(job.id)).toMatchObject({
        status: 'SENT',
        provider_message_id: 'late-provider-result',
      });
    },
  );

  it('reports an older exhausted job as uncertain in the event API', async () => {
    const job = await createJob();
    await pool.query(
      "UPDATE cloud_jobs SET status='FAILED',attempts=5,last_error='PREPARE_OR_SEND_FAILED' WHERE id=$1",
      [job.id],
    );
    const notifications = await new EventsRepository(pool).listEventNotifications(
      job.request.eventId,
      owner,
    );
    expect(notifications?.data).toEqual([
      expect.objectContaining({ id: job.id, status: 'PENDING', errorCode: 'UNCERTAIN' }),
    ]);
  });

  it('keeps a granted notification open for its outcome when dispatch retries are exhausted', async () => {
    await allow();
    const cloud = service();
    const job = await createJob(cloud);
    const grant = await claimAttempt(cloud, job);
    await dispatchFixture(cloud).exhaust(job.id);
    expect(await state(job.id)).toMatchObject({ status: 'PENDING', error_code: 'UNCERTAIN' });
    const result = outcome(job.id, job.request.eventId, grant.attemptId, {
      status: 'PROVIDER_ACCEPTED',
      providerCalled: true,
      providerId: 'granted-provider-result',
    });
    await cloud.cacheResult(job.id, result);
    await cloud.applyResult(result);
    expect(await state(job.id)).toMatchObject({
      status: 'SENT',
      provider_message_id: 'granted-provider-result',
    });
  });

  it('creates an owner-fenced, PII-free outbox entry through the central escalation repository', async () => {
    const cloud = service();
    const job = await createJob(cloud);
    const context = await cloud.context(job.id);
    expect(context).toEqual({
      cached_result: null,
      envelope: {
        schemaVersion: 1,
        type: 'notification.job',
        messageId: job.id,
        correlationId: job.request.eventId,
        occurredAt: expect.any(String),
        payload: {
          notificationId: job.id,
          eventId: job.request.eventId,
          ownerScopeId: owner,
          expectedEventVersion: 1,
          channel: 'SNS_EMAIL',
        },
      },
    });
    await expect(cloud.context(randomUUID())).rejects.toMatchObject({ status: 404 });
    await pool.query("UPDATE notifications SET delivery_driver='local' WHERE id=$1", [job.id]);
    await expect(cloud.context(job.id)).rejects.toMatchObject({ status: 404 });
  });

  it('skips local and Telegram intents and rolls back an intent on driver drift', async () => {
    const local = service({ NOTIFICATION_DRIVER: 'local' });
    const localJob = await createJob(local);
    const telegram = await intent(service(), 'TELEGRAM');
    await telegram.create();
    expect((await pool.query('SELECT id FROM cloud_jobs')).rows).toHaveLength(0);
    await expect(
      db.transaction((client) =>
        local.enqueueNotification(client, {
          notificationId: localJob.id,
          eventId: localJob.request.eventId,
          ownerScopeId: owner,
          expectedEventVersion: 1,
          channel: 'SNS_EMAIL',
        }),
      ),
    ).rejects.toThrow('transport not enabled');

    await pool.query("UPDATE cloud_transport_mode SET notification_driver='local'");
    const cloud = await intent();
    await expect(cloud.create()).rejects.toThrow('driver differs');
    expect(
      (await pool.query('SELECT id FROM events WHERE id=$1', [cloud.request.eventId])).rows,
    ).toHaveLength(0);
  });

  it('rejects direct enqueue for a mismatched DB version', async () => {
    const cloud = service();
    const job = await createJob(service({ NOTIFICATION_DRIVER: 'local' }));
    await expect(
      db.transaction((client) =>
        cloud.enqueueNotification(client, {
          notificationId: job.id,
          eventId: job.request.eventId,
          ownerScopeId: owner,
          expectedEventVersion: 2,
          channel: 'SNS_EMAIL',
        }),
      ),
    ).rejects.toThrow('version mismatch');
    expect((await pool.query('SELECT id FROM cloud_jobs')).rows).toHaveLength(0);
  });

  it('issues PII-free dry-run claims with stable retry and global claim IDs', async () => {
    const cloud = service();
    const job = await createJob(cloud);
    const granted = await claimAttempt(cloud, job);
    expect(granted).toMatchObject({
      mode: 'DRY_RUN',
      reason: 'BLOCKED_PROVIDER',
      delivery: {
        channel: 'SNS_EMAIL',
        recipientRef: `user:${owner}`,
        message: expect.stringMatching(/^\[ArgusAI\]\[DEV\]/),
      },
    });
    expect(granted.delivery).not.toHaveProperty('topicArn');
    expect(await claimAttempt(cloud, job)).toEqual(granted);
    await expect(
      cloud.claim(job.id, { ...job.request, claimId: randomUUID() }),
    ).rejects.toMatchObject({
      status: 409,
      response: { disposition: 'BUSY', retryAt: granted.leaseUntil },
    });
    const other = await createJob(cloud);
    await expect(
      cloud.claim(other.id, { ...other.request, claimId: job.request.claimId }),
    ).rejects.toMatchObject({ status: 409 });
  });

  it('validates the claim against the stored job and event', async () => {
    const cloud = service();
    const job = await createJob(cloud);
    await expect(cloud.claim(randomUUID(), job.request)).rejects.toMatchObject({ status: 404 });
    await expect(
      cloud.claim(job.id, { ...job.request, eventId: randomUUID() }),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      cloud.claim(job.id, { ...job.request, expectedEventVersion: 2 }),
    ).rejects.toMatchObject({ status: 409 });
    await pool.query("UPDATE notifications SET channel='SNS_SMS' WHERE id=$1", [job.id]);
    await expect(cloud.claim(job.id, job.request)).rejects.toMatchObject({ status: 409 });
  });

  it.each([
    ["UPDATE events SET status='RESOLVED' WHERE id=$1", 'RESOLVED', 'event'],
    ["UPDATE events SET status='CLOSED' WHERE id=$1", 'RESOLVED', 'event'],
    ["UPDATE events SET status='DETECTED' WHERE id=$1", 'CANCELLED', 'event'],
    ['UPDATE events SET version=2 WHERE id=$1', 'STALE_VERSION', 'event'],
    ["UPDATE cloud_jobs SET created_at=now()-interval '1 hour' WHERE id=$1", 'EXPIRED', 'job'],
    ["UPDATE notifications SET status='CONFIRMED' WHERE id=$1", 'ALREADY_SENT', 'job'],
    ["UPDATE notifications SET status='SENT' WHERE id=$1", 'ALREADY_SENT', 'job'],
    ["UPDATE notifications SET status='FAILED' WHERE id=$1", 'CANCELLED', 'job'],
    ['UPDATE cloud_jobs SET camera_id=NULL WHERE id=$1', 'CANCELLED', 'job'],
  ])('writes a durable no-op for %s', async (statement, reason, target) => {
    const cloud = service();
    const job = await createJob(cloud);
    await pool.query(statement, [target === 'event' ? job.request.eventId : job.id]);
    expect(await cloud.claim(job.id, job.request)).toEqual({
      notificationId: job.id,
      disposition: 'NO_OP',
      reason,
    });
    expect(await cloud.claim(job.id, job.request)).toMatchObject({ disposition: 'NO_OP', reason });
    expect((await pool.query('SELECT * FROM cloud_notification_attempts')).rows).toHaveLength(0);
    expect(
      (await pool.query('SELECT reason FROM cloud_notification_claim_decisions')).rows,
    ).toEqual([{ reason }]);
  });

  it('prevents an expired DRY_RUN grant from being renewed and cancels jobs when switched to local', async () => {
    const cloud = service();
    const job = await createJob(cloud);
    await claimAttempt(cloud, job);
    await expireAttempt(job.id);
    expect(await cloud.claim(job.id, job.request)).toMatchObject({ reason: 'EXPIRED' });
    const other = await createJob(cloud);
    expect(
      await service({ NOTIFICATION_DRIVER: 'local' }).claim(other.id, other.request),
    ).toMatchObject({ reason: 'CANCELLED' });
    const third = await createJob(cloud);
    await pool.query("UPDATE cloud_transport_mode SET notification_driver='local'");
    expect(await cloud.claim(third.id, third.request)).toMatchObject({ reason: 'CANCELLED' });
  });

  async function expireAttempt(id: string) {
    await pool.query(
      `UPDATE cloud_notification_attempts
       SET claimed_at=clock_timestamp()-interval '190s',lease_until=clock_timestamp()-interval '70s'
       WHERE notification_id=$1`,
      [id],
    );
  }

  it('locks out duplicate real sends, then accepts a late authoritative result from the original attempt', async () => {
    await allow();
    const cloud = service();
    const job = await createJob(cloud);
    const granted = await claimAttempt(cloud, job);
    expect(granted).toMatchObject({
      mode: 'REAL',
      delivery: { topicArn: topic, subject: '[ArgusAI][DEV] Phát hiện người — Fixture' },
    });
    await expect(cloud.claim(job.id, job.request)).rejects.toMatchObject({
      status: 409,
      response: { disposition: 'BUSY', retryAt: granted.leaseUntil },
    });
    await expireAttempt(job.id);
    expect(await cloud.claim(job.id, job.request)).toMatchObject({ reason: 'UNCERTAIN' });
    expect(await state(job.id)).toMatchObject({ status: 'PENDING', error_code: 'UNCERTAIN' });
    expect(await cloud.claim(job.id, { ...job.request, claimId: randomUUID() })).toMatchObject({
      reason: 'UNCERTAIN',
    });
    const accepted = outcome(job.id, job.request.eventId, granted.attemptId, {
      status: 'PROVIDER_ACCEPTED',
      providerCalled: true,
      providerId: 'sns-id',
    });
    await cloud.cacheResult(job.id, accepted);
    expect(await cloud.applyResult(accepted)).toEqual({
      outcomeId: accepted.messageId,
      disposition: 'ACCEPTED',
    });
    expect(await state(job.id)).toMatchObject({
      status: 'SENT',
      provider_message_id: 'sns-id',
      sent_at: expect.any(Date),
    });
    expect(await cloud.claim(job.id, job.request)).toMatchObject({ reason: 'ALREADY_SENT' });
  });

  it('prevents simultaneous REAL claims from bypassing the recipient cooldown or cap', async () => {
    await allow();
    const cloud = service({ SENDER_NOTIFICATION_CAP: '2' });
    const one = await createJob(cloud);
    const two = await createJob(cloud);
    const results = await Promise.allSettled([
      cloud.claim(one.id, one.request),
      cloud.claim(two.id, two.request),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((result) => result.status === 'rejected')).toMatchObject([
      { reason: { response: { disposition: 'BUSY' } } },
    ]);
    const index = results.findIndex((result) => result.status === 'fulfilled');
    await expireAttempt(index === 0 ? one.id : two.id);
    expect(await claimAttempt(cloud, index === 0 ? two : one)).toMatchObject({ mode: 'REAL' });
    const three = await createJob(cloud);
    expect(await cloud.claim(three.id, three.request)).toMatchObject({ reason: 'CAP_EXCEEDED' });
  });

  it('shares limits between contact records for the same verified destination', async () => {
    const cloud = service({ SNS_SMS_ENABLED: 'true', SENDER_NOTIFICATION_CAP: '2' });
    await allow('SNS_SMS', `contact:${contact}`);
    await allow('SNS_SMS', `contact:${alternateContact}`);
    const one = await createJob(cloud, 'SNS_SMS', contact);
    const two = await createJob(cloud, 'SNS_SMS', alternateContact);
    const results = await Promise.allSettled([
      cloud.claim(one.id, one.request),
      cloud.claim(two.id, two.request),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((result) => result.status === 'rejected')).toMatchObject([
      { reason: { response: { disposition: 'BUSY' } } },
    ]);
    const first = results[0].status === 'fulfilled';
    await expireAttempt(first ? one.id : two.id);
    expect(await claimAttempt(cloud, first ? two : one)).toMatchObject({ mode: 'REAL' });
    const three = await createJob(cloud, 'SNS_SMS', contact);
    expect(await cloud.claim(three.id, three.request)).toMatchObject({ reason: 'CAP_EXCEEDED' });
  });

  it('uses exact topic allowlisting, verified destination identity and same-household recipient access', async () => {
    await allow();
    const wrongTopic = service({ SNS_TOPIC_ARN: topic + '-other' });
    expect(await claimAttempt(wrongTopic, await createJob(wrongTopic))).toMatchObject({
      reason: 'BLOCKED_PROVIDER',
    });
    const cloud = service({ SENDER_DRY_RUN: 'true' });
    const dryRun = await claimAttempt(cloud, await createJob(cloud));
    expect(dryRun.mode).toBe('DRY_RUN');
    expect(dryRun).not.toHaveProperty('reason');
    expect(dryRun.delivery).not.toHaveProperty('topicArn');
    await pool.query('DELETE FROM cloud_notification_routes');
    await allow('SNS_EMAIL', `user:${foreignUser}`, 'foreign@example.test');
    expect(
      await claimAttempt(cloud, await createJob(cloud, 'SNS_EMAIL', undefined, foreignUser)),
    ).toMatchObject({ reason: 'BLOCKED_PROVIDER' });
    await pool.query('DELETE FROM cloud_notification_routes');
    await allow('SNS_EMAIL', `user:${owner}`, 'different@example.test');
    expect(await claimAttempt(cloud, await createJob(cloud))).toMatchObject({
      reason: 'BLOCKED_PROVIDER',
    });
  });

  it('routes verified SMS and Connect contacts through provider-specific settings', async () => {
    const cloud = service({
      SNS_SMS_ENABLED: 'true',
      CONNECT_INSTANCE_ID: 'instance',
      CONNECT_CONTACT_FLOW_ID: 'flow',
      CONNECT_SOURCE_PHONE_NUMBER: phone,
    });
    await allow('SNS_SMS');
    await allow('CONNECT_CALL', `contact:${contact}`);
    expect(await claimAttempt(cloud, await createJob(cloud, 'SNS_SMS'))).toMatchObject({
      mode: 'REAL',
      delivery: { destination: phone },
    });
    expect(
      await claimAttempt(cloud, await createJob(cloud, 'CONNECT_CALL', contact)),
    ).toMatchObject({
      mode: 'REAL',
      delivery: {
        recipientRef: `contact:${contact}`,
        destination: phone,
        instanceId: 'instance',
        contactFlowId: 'flow',
        sourcePhoneNumber: phone,
      },
    });
    const unsupported = service();
    expect(
      await claimAttempt(unsupported, await createJob(unsupported, 'CONNECT_CALL', contact)),
    ).toMatchObject({ reason: 'BLOCKED_PROVIDER' });
    await pool.query('UPDATE emergency_contacts SET is_enabled=false WHERE id=$1', [contact]);
    try {
      expect(
        await claimAttempt(cloud, await createJob(cloud, 'CONNECT_CALL', contact)),
      ).toMatchObject({ reason: 'BLOCKED_PROVIDER' });
    } finally {
      await pool.query('UPDATE emergency_contacts SET is_enabled=true WHERE id=$1', [contact]);
    }
  });

  it('resolves the first verified same-owner emergency contact for automatic Connect intents', async () => {
    const cloud = service({
      CONNECT_INSTANCE_ID: 'instance',
      CONNECT_CONTACT_FLOW_ID: 'flow',
      CONNECT_SOURCE_PHONE_NUMBER: phone,
    });
    await allow('CONNECT_CALL', `contact:${contact}`);
    await allow('CONNECT_CALL', `contact:${alternateContact}`);
    const job = await createJob(cloud, 'CONNECT_CALL');
    const record = () =>
      pool.query('SELECT emergency_contact_id FROM notifications WHERE id=$1', [job.id]);
    expect((await record()).rows).toEqual([{ emergency_contact_id: contact }]);
    expect(await claimAttempt(cloud, job)).toMatchObject({
      mode: 'REAL',
      delivery: { recipientRef: `contact:${contact}` },
    });
  });

  it('authorizes an eVoice call from the personal settings and stores the provider ID', async () => {
    const testPhone = '+84901234567';
    const cloud = service({
      APP_ENV: 'staging',
      NOTIFICATION_VOICE_PROVIDER: 'evoice',
      EVOICE_TEMPLATE_ID: 'test-template',
    });
    const { settings, send } = personalOtpSettings();
    await settings.set(owner, { phone: testPhone, callEnabled: true, smsEnabled: false });
    const unverified = await createJob(cloud, 'CONNECT_CALL');
    await pool.query("UPDATE events SET status='ESCALATED' WHERE id=$1", [
      unverified.request.eventId,
    ]);
    expect(await claimAttempt(cloud, unverified)).toMatchObject({
      mode: 'DRY_RUN',
      reason: 'BLOCKED_PROVIDER',
    });
    await settings.requestOtp(owner);
    await settings.verify(owner, send.mock.calls[0][1]);
    const job = await createJob(cloud, 'CONNECT_CALL');
    await pool.query(
      "UPDATE events SET status='ESCALATED',event_type='FALL_DETECTED',detected_at=$2 WHERE id=$1",
      [job.request.eventId, '2026-12-06T13:15:00Z'],
    );
    const grant = await claimAttempt(cloud, job);
    expect(grant).toMatchObject({
      mode: 'REAL',
      delivery: {
        destination: testPhone,
        recipientRef: `user:${owner}`,
        evoice: {
          templateId: 'test-template',
          variables: ['dấu hiệu té ngã', 'Fixture', expect.stringContaining('20:15')],
        },
      },
    });
    const accepted = outcome(job.id, job.request.eventId, grant.attemptId, {
      status: 'PROVIDER_ACCEPTED',
      providerCalled: true,
      providerId: 'evoice-call-id',
    });
    await cloud.cacheResult(job.id, accepted);
    await cloud.applyResult(accepted);
    expect(await state(job.id)).toMatchObject({
      status: 'SENT',
      provider_message_id: 'evoice-call-id',
    });
    expect(await cloud.claim(job.id, job.request)).toMatchObject({ reason: 'ALREADY_SENT' });
  });

  it('uses only opted-in members with camera access and invalidates queued calls after settings change', async () => {
    const viewer = randomUUID();
    const testPhone = '+84901234567';
    const otherPhone = '+84901234568';
    const settings = new PhoneNotificationSettingsService(db);
    const cloud = service({
      APP_ENV: 'staging',
      NOTIFICATION_VOICE_PROVIDER: 'evoice',
      EVOICE_TEMPLATE_ID: 'test-template',
    });
    await pool.query(
      `INSERT INTO users(id,email,password_hash,full_name,role,household_owner_id)
      VALUES($1,'voice-no-access@example.test','hash','Viewer','VIEWER',$2)`,
      [viewer, owner],
    );
    try {
      await registerPhone(owner, testPhone);
      await registerPhone(viewer, otherPhone);
      await registerPhone(foreignUser, '+84901234569');
      const job = await createJob(cloud, 'CONNECT_CALL');
      await pool.query("UPDATE events SET status='ESCALATED' WHERE id=$1", [job.request.eventId]);
      const recipients = await pool.query(
        'SELECT recipient_user_id FROM notifications WHERE event_id=$1',
        [job.request.eventId],
      );
      expect(recipients.rows).toEqual([{ recipient_user_id: owner }]);
      // Switching off and back on rotates the registration; the old job cannot call.
      await settings.set(owner, { callEnabled: false, smsEnabled: false });
      await settings.set(owner, { callEnabled: true, smsEnabled: false });
      expect(await claimAttempt(cloud, job)).toMatchObject({
        mode: 'DRY_RUN',
        reason: 'BLOCKED_PROVIDER',
      });

      await pool.query(
        'INSERT INTO camera_access_grants(user_id,camera_id,can_live,can_playback) VALUES($1,$2,true,false)',
        [viewer, camera],
      );
      // Two members using the same number receive a single call.
      await pool.query(
        "UPDATE phone_alert_otp_requests SET requested_at=clock_timestamp()-interval '61 seconds'",
      );
      await registerPhone(viewer, testPhone);
      const duplicate = await createJob(cloud, 'CONNECT_CALL');
      expect(
        (
          await pool.query('SELECT id FROM notifications WHERE event_id=$1', [
            duplicate.request.eventId,
          ])
        ).rowCount,
      ).toBe(1);
      await settings.set(owner, { phone: null, callEnabled: false, smsEnabled: false });
      await settings.set(viewer, { phone: otherPhone, callEnabled: false, smsEnabled: false });
      // Existing emergency-contact records are not used as an automatic fallback.
      await pool.query('UPDATE emergency_contacts SET phone_e164=$2 WHERE id=$1', [
        contact,
        testPhone,
      ]);
      await allow('CONNECT_CALL', `contact:${contact}`, testPhone);
      const off = await createJob(cloud, 'CONNECT_CALL');
      await pool.query("UPDATE events SET status='ESCALATED' WHERE id=$1", [off.request.eventId]);
      expect(await claimAttempt(cloud, off)).toMatchObject({
        mode: 'DRY_RUN',
        reason: 'BLOCKED_PROVIDER',
      });
    } finally {
      await pool.query('DELETE FROM events WHERE camera_id=$1', [camera]);
      await pool.query('DELETE FROM users WHERE id=$1', [viewer]);
      await pool.query('UPDATE emergency_contacts SET phone_e164=$2 WHERE id=$1', [contact, phone]);
    }
  });

  it.each([
    ['ANSWERED_CONFIRMED', 'CLOSED', 1],
    ['ANSWERED_NO_INPUT', 'ESCALATED', 0],
    ['NO_ANSWER_OR_FAILED', 'ESCALATED', 0],
  ])(
    'fans out to three opted-in household members and reconciles %s',
    async (callOutcome, eventStatus, confirmationCount) => {
      const members = [owner, randomUUID(), randomUUID()];
      const numbers = ['+84901234567', '+84901234568', '+84901234569'];
      const settings = {
        APP_ENV: 'staging',
        NOTIFICATION_VOICE_PROVIDER: 'evoice',
        EVOICE_TEMPLATE_ID: 'test-template',
      };
      const cloud = service(settings);
      let testedEvent: string | undefined;
      await pool.query(
        `INSERT INTO users(id,email,password_hash,full_name,role,household_owner_id)
        VALUES ($1,'voice-member1@example.test','hash','Member one','CAREGIVER',$3),
               ($2,'voice-member2@example.test','hash','Member two','VIEWER',$3)`,
        [members[1], members[2], owner],
      );
      await pool.query(
        'INSERT INTO camera_access_grants(user_id,camera_id,can_live,can_playback) VALUES($1,$2,true,true)',
        [members[2], camera],
      );
      try {
        for (const [index, id] of members.entries()) {
          expect(
            await registerPhone(id, numbers[index], { NOTIFICATION_DRIVER: 'sqs', ...settings }),
          ).toMatchObject({ callAvailable: true, callEnabled: true, status: 'VERIFIED' });
        }
        const job = await createJob(cloud, 'CONNECT_CALL');
        testedEvent = job.request.eventId;
        await pool.query("UPDATE events SET status='ESCALATED' WHERE id=$1", [job.request.eventId]);
        const { rows } = await pool.query<{ id: string; recipient_user_id: string }>(
          "SELECT id,recipient_user_id FROM notifications WHERE event_id=$1 AND channel='CONNECT_CALL'",
          [job.request.eventId],
        );
        expect(rows).toHaveLength(3);
        expect(rows.map((row) => row.recipient_user_id).sort()).toEqual([...members].sort());
        const granted = await Promise.all(
          rows.map((row) => cloud.claim(row.id, { ...job.request, claimId: row.id })),
        );
        expect(
          granted.every((grant) => grant.disposition === 'CLAIMED' && grant.mode === 'REAL'),
        ).toBe(true);
        for (const [index, grant] of granted.entries()) {
          if (grant.disposition !== 'CLAIMED') throw new Error('Expected claim');
          const accepted = outcome(rows[index].id, job.request.eventId, grant.attemptId, {
            status: 'PROVIDER_ACCEPTED',
            providerCalled: true,
            providerId: `call-${index}`,
          });
          await cloud.cacheResult(rows[index].id, accepted);
          await cloud.applyResult(accepted);
        }
        const lookup = jest.fn().mockResolvedValue({ outcome: callOutcome, durationSeconds: 20 });
        await pool.query(
          "UPDATE evoice_call_results SET accepted_at=clock_timestamp()-interval '4 minutes' WHERE notification_id=ANY($1::uuid[])",
          [rows.map((row) => row.id)],
        );
        const results = new EvoiceResultsService(new ConfigService(settings), db, {
          enabled: true,
          lookup,
        } as unknown as EvoiceResultsProvider);
        await Promise.all([results.verifyDue(), results.callback('call-1')]);
        const result = await pool.query('SELECT status FROM events WHERE id=$1', [
          job.request.eventId,
        ]);
        expect(result.rows).toEqual([{ status: eventStatus }]);
        const history = await new EventsRepository(pool).listEventNotifications(
          job.request.eventId,
          owner,
        );
        expect(history?.data.map((item) => item.recipientName).sort()).toEqual(
          ['Member one', 'Member two', 'Owner'].sort(),
        );
        expect(history?.data.every((item) => item.callOutcome === callOutcome)).toBe(true);
        const confirmations = await pool.query(
          "SELECT user_id FROM confirmations WHERE event_id=$1 AND phase='EMERGENCY' AND is_authoritative",
          [job.request.eventId],
        );
        expect(confirmations.rows).toHaveLength(confirmationCount);
        if (confirmationCount) expect(members).toContain(confirmations.rows[0].user_id);
        expect(
          (
            await pool.query(
              "SELECT id FROM event_status_history WHERE event_id=$1 AND to_status='CLOSED'",
              [job.request.eventId],
            )
          ).rowCount,
        ).toBe(confirmationCount);
        expect(
          (
            await pool.query(
              "SELECT id FROM notifications WHERE event_id=$1 AND status='CONFIRMED'",
              [job.request.eventId],
            )
          ).rowCount,
        ).toBe(confirmationCount);
        expect(
          (
            await pool.query('SELECT id FROM notifications WHERE event_id=$1', [
              job.request.eventId,
            ])
          ).rowCount,
        ).toBe(3);
        await results.verifyDue();
        expect(lookup).toHaveBeenCalledTimes(3);
      } finally {
        if (testedEvent) await pool.query('DELETE FROM events WHERE id=$1', [testedEvent]);
        await pool.query('DELETE FROM users WHERE id=ANY($1::uuid[])', [members.slice(1)]);
      }
    },
  );

  it('blocks automatic Connect without an eligible contact even with an owner and a foreign route', async () => {
    const cloud = service({
      CONNECT_INSTANCE_ID: 'instance',
      CONNECT_CONTACT_FLOW_ID: 'flow',
      CONNECT_SOURCE_PHONE_NUMBER: phone,
    });
    const foreignContact = randomUUID();
    await pool.query(
      `INSERT INTO emergency_contacts(id,owner_user_id,name,phone_e164,is_verified)
       VALUES ($1,$2,'Foreign contact',$3,true)`,
      [foreignContact, foreignUser, phone],
    );
    await allow('CONNECT_CALL');
    await allow('CONNECT_CALL', `contact:${foreignContact}`);
    await pool.query('UPDATE emergency_contacts SET is_enabled=false WHERE owner_user_id=$1', [
      owner,
    ]);
    try {
      const job = await createJob(cloud, 'CONNECT_CALL');
      expect(
        (await pool.query('SELECT emergency_contact_id FROM notifications WHERE id=$1', [job.id]))
          .rows,
      ).toEqual([{ emergency_contact_id: null }]);
      expect(await claimAttempt(cloud, job)).toMatchObject({
        mode: 'DRY_RUN',
        reason: 'BLOCKED_PROVIDER',
      });
      expect(
        await claimAttempt(cloud, await createJob(cloud, 'CONNECT_CALL', undefined, owner)),
      ).toMatchObject({ mode: 'REAL', delivery: { recipientRef: `user:${owner}` } });
    } finally {
      await pool.query('UPDATE emergency_contacts SET is_enabled=true WHERE owner_user_id=$1', [
        owner,
      ]);
      await pool.query('DELETE FROM emergency_contacts WHERE id=$1', [foreignContact]);
    }
  });

  it('keeps camera-less legacy intents local even when SQS is enabled', async () => {
    const cloud = service();
    const job = await createJob(cloud, 'CONNECT_CALL', undefined, owner, null);
    expect(await state(job.id)).toMatchObject({ status: 'PENDING' });
    await expect(cloud.context(job.id)).rejects.toMatchObject({ status: 404 });
  });

  it('reserves provider cooldown through the first grant lease and releases proven no-call outcomes', async () => {
    await allow();
    const cloud = service();
    const pending = await createJob(cloud);
    const grant = await claimAttempt(cloud, pending);
    await pool.query(
      "UPDATE cloud_notification_attempts SET claimed_at=clock_timestamp()-interval '65s' WHERE notification_id=$1",
      [pending.id],
    );
    const second = await createJob(cloud);
    await expect(cloud.claim(second.id, second.request)).rejects.toMatchObject({
      status: 409,
      response: { retryAt: new Date(Date.parse(grant.leaseUntil) + 60_000).toISOString() },
    });
    await cloud.submitOutcome(
      pending.id,
      outcome(pending.id, pending.request.eventId, grant.attemptId, {
        status: 'FAILED',
        providerCalled: false,
      }).payload,
    );
    expect(await claimAttempt(cloud, second)).toMatchObject({ mode: 'REAL' });
  });

  it('reserves current UTC day budget for a provider grant made before midnight', async () => {
    await allow();
    const cloud = service({ SENDER_NOTIFICATION_CAP: '1' });
    const prior = await createJob(cloud);
    await claimAttempt(cloud, prior);
    await pool.query(
      `UPDATE cloud_notification_attempts
       SET claimed_at=date_trunc('day',clock_timestamp(),'UTC')-interval '1 min',
           lease_until=date_trunc('day',clock_timestamp(),'UTC')+interval '1 min'
       WHERE notification_id=$1`,
      [prior.id],
    );
    const next = await createJob(cloud);
    expect(await cloud.claim(next.id, next.request)).toMatchObject({ reason: 'CAP_EXCEEDED' });
  });

  it.each([
    ['DRY_RUN', 'BLOCKED_PROVIDER', 'BLOCKED_PROVIDER'],
    ['DRY_RUN', 'SENDER_DRY_RUN', 'SENDER_DRY_RUN'],
    ['FAILED', 'LEASE_EXPIRED', 'LEASE_EXPIRED'],
    ['FAILED', 'untrusted external address contact@example.test', 'FAILED'],
  ] as const)('stores only a safe error code for %s reasons', async (status, reason, errorCode) => {
    const cloud = service();
    const job = await createJob(cloud);
    const granted = await claimAttempt(cloud, job);
    await cloud.submitOutcome(
      job.id,
      outcome(job.id, job.request.eventId, granted.attemptId, {
        status,
        reason,
      }).payload,
    );
    expect(await state(job.id)).toMatchObject({ error_code: errorCode });
  });

  it('rejects a queue result without the authenticated durable cache', async () => {
    const cloud = service();
    const job = await createJob(cloud);
    const granted = await claimAttempt(cloud, job);
    const message = outcome(job.id, job.request.eventId, granted.attemptId);
    await expect(cloud.applyResult(message)).rejects.toMatchObject({ status: 409 });
    expect((await cloud.context(job.id)).cached_result).toBeNull();
    expect((await pool.query('SELECT id FROM cloud_result_receipts')).rows).toHaveLength(0);
    expect(
      (await pool.query('SELECT outcome_id FROM cloud_notification_outcomes')).rows,
    ).toHaveLength(0);
    expect(await state(job.id)).toMatchObject({ status: 'PENDING' });
  });

  it('caches a canonical outcome before apply, handles replay, and refuses a conflicting body', async () => {
    const cloud = service();
    const job = await createJob(cloud);
    const granted = await claimAttempt(cloud, job);
    const message = outcome(job.id, job.request.eventId, granted.attemptId);
    expect(await cloud.cacheResult(job.id, message)).toEqual(message);
    expect(await cloud.cacheResult(job.id, message)).toEqual(message);
    expect((await cloud.context(job.id)).cached_result).toEqual(message);
    expect(await state(job.id)).toMatchObject({ status: 'PENDING' });
    await expect(cloud.claim(job.id, job.request)).rejects.toMatchObject({
      status: 409,
      response: { disposition: 'BUSY' },
    });
    const changed = { ...message, payload: { ...message.payload, reason: 'changed' } };
    await expect(cloud.cacheResult(job.id, changed)).rejects.toMatchObject({ status: 409 });
    expect(await cloud.applyResult(message)).toMatchObject({ disposition: 'ACCEPTED' });
    expect(await cloud.applyResult(message)).toMatchObject({ disposition: 'DUPLICATE' });
    expect(await cloud.submitOutcome(job.id, message.payload)).toMatchObject({
      disposition: 'DUPLICATE',
    });
    expect(await state(job.id)).toMatchObject({ status: 'SKIPPED', error_code: 'DRY_RUN' });
    expect((await pool.query('SELECT id FROM cloud_result_receipts')).rows).toHaveLength(1);
    expect(
      (await pool.query('SELECT notification_id FROM cloud_notification_outcomes')).rows,
    ).toEqual([{ notification_id: job.id }]);
    await expect(
      cloud.applyResult(outcome(job.id, job.request.eventId, granted.attemptId)),
    ).rejects.toMatchObject({ status: 409 });
  });

  it.each([
    ['FAILED', 'FAILED'],
    ['UNCERTAIN', 'PENDING'],
  ] as const)(
    'maps %s and records repeat without a second outcome',
    async (outcomeStatus, notificationStatus) => {
      const cloud = service();
      const job = await createJob(cloud);
      const granted = await claimAttempt(cloud, job);
      const message = outcome(job.id, job.request.eventId, granted.attemptId, {
        status: outcomeStatus,
      });
      expect(await cloud.submitOutcome(job.id, message.payload)).toMatchObject({
        disposition: 'ACCEPTED',
      });
      expect(await cloud.submitOutcome(job.id, message.payload)).toMatchObject({
        disposition: 'DUPLICATE',
      });
      expect(await state(job.id)).toMatchObject({
        status: notificationStatus,
        error_code: outcomeStatus,
      });
      expect(await cloud.claim(job.id, job.request)).toMatchObject({
        disposition: 'NO_OP',
        reason: outcomeStatus === 'UNCERTAIN' ? 'UNCERTAIN' : 'CANCELLED',
      });
    },
  );

  it('validates envelope contract, route ID, owner, attempt, channel and mode before persisting', async () => {
    const cloud = service();
    const job = await createJob(cloud);
    const granted = await claimAttempt(cloud, job);
    const message = outcome(job.id, job.request.eventId, granted.attemptId);
    await expect(cloud.cacheResult(job.id, {})).rejects.toMatchObject({ status: 400 });
    await expect(
      cloud.cacheResult(job.id, (await cloud.context(job.id)).envelope),
    ).rejects.toMatchObject({ status: 400 });
    await expect(cloud.cacheResult(randomUUID(), message)).rejects.toMatchObject({ status: 400 });
    await expect(cloud.submitOutcome(randomUUID(), message.payload)).rejects.toMatchObject({
      status: 400,
    });
    await expect(cloud.submitOutcome(job.id, null)).rejects.toMatchObject({ status: 400 });
    await expect(
      cloud.applyResult(outcome(randomUUID(), randomUUID(), randomUUID())),
    ).rejects.toMatchObject({ status: 404 });
    for (const invalid of [
      { ownerScopeId: foreignUser },
      { attemptId: randomUUID() },
      { status: 'PROVIDER_ACCEPTED', providerCalled: true, providerId: 'provider-id' } as const,
      { status: 'FAILED', providerId: 'provider-id' } as const,
    ]) {
      await expect(
        cloud.applyResult({ ...message, payload: { ...message.payload, ...invalid } }),
      ).rejects.toMatchObject({ status: 409 });
    }
    await expect(
      cloud.applyResult(outcome(job.id, randomUUID(), granted.attemptId)),
    ).rejects.toMatchObject({ status: 409 });
    await pool.query(
      "UPDATE cloud_notification_attempts SET channel='SNS_SMS' WHERE attempt_id=$1",
      [granted.attemptId],
    );
    await expect(cloud.applyResult(message)).rejects.toMatchObject({ status: 409 });
    expect((await cloud.context(job.id)).cached_result).toBeNull();
    expect((await pool.query('SELECT id FROM cloud_result_receipts')).rows).toHaveLength(0);
  });

  it('allows only one job to durably cache an outcome ID across concurrent workers', async () => {
    const cloud = service();
    const job = await createJob(cloud);
    const other = await createJob(cloud);
    const first = await claimAttempt(cloud, job);
    const second = await claimAttempt(cloud, other);
    const message = outcome(job.id, job.request.eventId, first.attemptId);
    const collision = outcome(other.id, other.request.eventId, second.attemptId, {
      outcomeId: message.messageId,
    });
    const results = await Promise.allSettled([
      cloud.cacheResult(job.id, message),
      cloud.cacheResult(other.id, collision),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((result) => result.status === 'rejected')).toMatchObject([
      { reason: { status: 409 } },
    ]);
  });

  it('rolls back receipts and canonical cache when an outcome write fails and rejects cross-job receipt collisions', async () => {
    const cloud = service();
    const job = await createJob(cloud);
    const granted = await claimAttempt(cloud, job);
    const message = outcome(job.id, job.request.eventId, granted.attemptId);
    await pool.query(
      "ALTER TABLE cloud_notification_outcomes ADD CONSTRAINT reject_dry_run CHECK (status <> 'DRY_RUN')",
    );
    try {
      await expect(cloud.submitOutcome(job.id, message.payload)).rejects.toThrow('reject_dry_run');
    } finally {
      await pool.query('ALTER TABLE cloud_notification_outcomes DROP CONSTRAINT reject_dry_run');
    }
    expect((await cloud.context(job.id)).cached_result).toBeNull();
    expect((await pool.query('SELECT id FROM cloud_result_receipts')).rows).toHaveLength(0);
    expect(await state(job.id)).toMatchObject({ status: 'PENDING' });
    await cloud.cacheResult(job.id, message);
    await cloud.applyResult(message);
    const other = await createJob(cloud);
    const otherGrant = await claimAttempt(cloud, other);
    await expect(
      cloud.cacheResult(
        other.id,
        outcome(other.id, other.request.eventId, otherGrant.attemptId, {
          outcomeId: message.messageId,
        }),
      ),
    ).rejects.toMatchObject({ status: 409 });
  });
});
