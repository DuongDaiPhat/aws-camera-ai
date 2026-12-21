import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { PoolClient } from 'pg';
import type { DatabaseService } from '../../../src/database/database.service';
import { claimNotification, matchesJob } from '../../../src/notification-cloud/notification-claim';
import type { NotificationConfig } from '../../../src/notification-cloud/notification-cloud.config';
import { NotificationCloudService } from '../../../src/notification-cloud/notification-cloud.service';
import type {
  AttemptRow,
  ClaimJobRow,
  OutcomeEnvelope,
} from '../../../src/notification-cloud/notification-cloud.types';
import {
  dryRunDelivery,
  readDelivery,
} from '../../../src/notification-cloud/notification-delivery';

const NOTIFICATION_ID = '11111111-1111-4111-8111-111111111111';
const EVENT_ID = '22222222-2222-4222-8222-222222222222';
const OWNER_ID = '33333333-3333-4333-8333-333333333333';
const CAMERA_ID = '44444444-4444-4444-8444-444444444444';
const ATTEMPT_ID = '55555555-5555-4555-8555-555555555555';
const OUTCOME_ID = '66666666-6666-4666-8666-666666666666';
const REG_ID = '77777777-7777-4777-8777-777777777777';
const CONTACT_ID = '88888888-8888-4888-8888-888888888888';
const TOPIC = 'arn:aws:sns:ap-southeast-1:123456789012:argusai-staging-incident-email';
const TOPIC_PREFIX = `${TOPIC}-user-`;

function makeConfig(overrides: Partial<NotificationConfig> = {}): NotificationConfig {
  return {
    driver: 'sqs',
    environment: 'staging',
    dryRun: false,
    lease: 60,
    intentTtl: 900,
    cooldown: 300,
    cap: 5,
    topicArn: TOPIC,
    emailTopicPrefix: TOPIC_PREFIX,
    smsEnabled: true,
    voiceProvider: 'connect',
    evoiceTemplateId: undefined,
    evoiceTestPhone: undefined,
    evoiceTestPhones: [],
    connectInstanceId: 'inst-1',
    connectContactFlowId: 'flow-1',
    connectSourcePhoneNumber: '+12025550102',
    ...overrides,
  };
}

function makeJobRow(overrides: Partial<ClaimJobRow> = {}): ClaimJobRow {
  const channel = overrides.channel ?? 'SNS_EMAIL';
  return {
    envelope: {
      schemaVersion: 1,
      type: 'notification.job',
      messageId: NOTIFICATION_ID,
      correlationId: EVENT_ID,
      occurredAt: '2026-12-06T00:00:00.000Z',
      payload: {
        notificationId: NOTIFICATION_ID,
        eventId: EVENT_ID,
        ownerScopeId: OWNER_ID,
        expectedEventVersion: 3,
        channel,
      },
    },
    cached_result: null,
    owner_user_id: OWNER_ID,
    job_event_id: EVENT_ID,
    job_camera_id: CAMERA_ID,
    event_id: EVENT_ID,
    channel,
    delivery_driver: 'sqs',
    status: 'PENDING',
    event_status: 'ESCALATED',
    event_type: 'FALL_DETECTED',
    detected_at: new Date('2026-12-06T13:15:00Z'),
    camera_name: 'Camera phòng khách',
    zone_name: null,
    event_version: 3,
    camera_id: CAMERA_ID,
    current_owner: OWNER_ID,
    recipient_user_id: OWNER_ID,
    emergency_contact_id: null,
    recipient_registration_id: null,
    cloud_contact_required: false,
    claim_reason: null,
    current_driver: 'sqs',
    expired: false,
    ...overrides,
  };
}

function makeAttemptRow(overrides: Partial<AttemptRow & { live?: boolean }> = {}) {
  return {
    attempt_id: ATTEMPT_ID,
    notification_id: NOTIFICATION_ID,
    claim_id: NOTIFICATION_ID,
    owner_user_id: OWNER_ID,
    recipient_ref: `user:${OWNER_ID}`,
    channel: 'SNS_EMAIL' as const,
    mode: 'REAL' as const,
    blocked_provider: false,
    recipient_key: 'hash-key',
    lease_until: new Date('2099-01-01T00:00:00.000Z'),
    uncertain_at: null,
    live: true,
    ...overrides,
  };
}

function makeOutcomeEnvelope(overrides: Partial<OutcomeEnvelope['payload']> = {}): OutcomeEnvelope {
  const payload = {
    outcomeId: OUTCOME_ID,
    notificationId: NOTIFICATION_ID,
    attemptId: ATTEMPT_ID,
    eventId: EVENT_ID,
    ownerScopeId: OWNER_ID,
    status: 'PROVIDER_ACCEPTED' as const,
    providerCalled: true,
    providerId: 'msg-123',
    reason: null,
    ...overrides,
  };
  return {
    schemaVersion: 1,
    type: 'notification.outcome',
    messageId: payload.outcomeId,
    correlationId: payload.eventId,
    occurredAt: '2026-12-06T00:05:00.000Z',
    payload,
  };
}

function makeClient(responses: Array<{ rows?: unknown[]; rowCount?: number }>) {
  const queue = [...responses];
  const query = jest.fn(async () => {
    const next = queue.shift() ?? { rows: [], rowCount: 0 };
    return {
      rows: next.rows ?? [],
      rowCount: next.rowCount ?? (next.rows ? next.rows.length : 0),
    };
  });
  return { query } as unknown as PoolClient & { query: jest.Mock };
}

describe('notification-delivery (readDelivery & dryRunDelivery)', () => {
  it('returns null recipientKey when cloud_contact_required is true without emergency_contact_id', async () => {
    const client = makeClient([]);
    const job = makeJobRow({ cloud_contact_required: true, emergency_contact_id: null });
    const res = await readDelivery(client, job, makeConfig({ emailTopicPrefix: undefined }));

    expect(res.recipientKey).toBeNull();
    expect(res.delivery.recipientRef).toBe('contact:unavailable');
    expect(client.query).not.toHaveBeenCalled();
  });

  it('returns null recipientKey when personal flag mismatches config personal alert setting', async () => {
    const client = makeClient([]);
    const job = makeJobRow({ recipient_registration_id: null });
    // config has emailTopicPrefix => usesPersonalAlertSettings returns true, but job.recipient_registration_id is null
    const res = await readDelivery(client, job, makeConfig());

    expect(res.recipientKey).toBeNull();
    expect(client.query).not.toHaveBeenCalled();
  });

  it('reads personal SNS_EMAIL route and hashes lowercase destination', async () => {
    const personalTopic = `${TOPIC_PREFIX}${REG_ID}`;
    const client = makeClient([
      { rows: [{ destination: 'Caregiver@Example.Test', topic_arn: personalTopic }] },
    ]);
    const job = makeJobRow({ recipient_registration_id: REG_ID });
    const res = await readDelivery(client, job, makeConfig());

    expect(res.recipientKey).toMatch(/^[a-f0-9]{64}$/);
    expect(res.delivery).toEqual({
      channel: 'SNS_EMAIL',
      recipientRef: `user:${OWNER_ID}`,
      message: '[ArgusAI][STAGING] A new incident needs review. Open ArgusAI for details.',
      topicArn: personalTopic,
      destination: 'Caregiver@Example.Test',
      subject: '[ArgusAI][STAGING] New incident',
    });
  });

  it('returns null recipientKey when personal email route is missing or topic_arn mismatches', async () => {
    const emptyClient = makeClient([{ rows: [] }]);
    const job = makeJobRow({ recipient_registration_id: REG_ID });
    expect((await readDelivery(emptyClient, job, makeConfig())).recipientKey).toBeNull();

    const mismatchClient = makeClient([
      { rows: [{ destination: 'a@b.c', topic_arn: 'arn:wrong' }] },
    ]);
    expect((await readDelivery(mismatchClient, job, makeConfig())).recipientKey).toBeNull();
  });

  it('reads shared SNS_EMAIL route when emailTopicPrefix is unset', async () => {
    const client = makeClient([{ rows: [{ destination: 'Owner@Test.com', topic_arn: TOPIC }] }]);
    const job = makeJobRow({ recipient_registration_id: null, emergency_contact_id: CONTACT_ID });
    const res = await readDelivery(
      client,
      job,
      makeConfig({ emailTopicPrefix: undefined, environment: undefined }),
    );

    expect(res.recipientKey).toMatch(/^[a-f0-9]{64}$/);
    expect(res.delivery.recipientRef).toBe(`contact:${CONTACT_ID}`);
    expect(res.delivery.topicArn).toBe(TOPIC);
    expect(res.delivery.destination).toBeUndefined();
    expect(res.delivery.message).toContain('[ArgusAI][DEV]');
  });

  it('reads SNS_SMS route when smsEnabled is true and blocks when false', async () => {
    const job = makeJobRow({ channel: 'SNS_SMS' });
    const clientOk = makeClient([{ rows: [{ destination: '+84901234567', topic_arn: null }] }]);
    const ok = await readDelivery(clientOk, job, makeConfig({ smsEnabled: true }));
    expect(ok.recipientKey).toMatch(/^[a-f0-9]{64}$/);
    expect(ok.delivery.destination).toBe('+84901234567');

    const clientBlocked = makeClient([
      { rows: [{ destination: '+84901234567', topic_arn: null }] },
    ]);
    const blocked = await readDelivery(clientBlocked, job, makeConfig({ smsEnabled: false }));
    expect(blocked.recipientKey).toBeNull();
  });

  it('reads CONNECT_CALL route with instanceId, contactFlowId, sourcePhoneNumber', async () => {
    const job = makeJobRow({ channel: 'CONNECT_CALL', emergency_contact_id: CONTACT_ID });
    const client = makeClient([{ rows: [{ destination: '+84909998888', topic_arn: null }] }]);
    const res = await readDelivery(client, job, makeConfig());

    expect(res.recipientKey).toMatch(/^[a-f0-9]{64}$/);
    expect(res.delivery).toMatchObject({
      channel: 'CONNECT_CALL',
      recipientRef: `contact:${CONTACT_ID}`,
      destination: '+84909998888',
      instanceId: 'inst-1',
      contactFlowId: 'flow-1',
      sourcePhoneNumber: '+12025550102',
    });
  });

  it('dryRunDelivery strips sensitive provider routing fields', () => {
    expect(
      dryRunDelivery({
        channel: 'CONNECT_CALL',
        recipientRef: `contact:${CONTACT_ID}`,
        message: 'msg',
        destination: '+84909998888',
        instanceId: 'inst-1',
        contactFlowId: 'flow-1',
        sourcePhoneNumber: '+12025550102',
        evoice: { templateId: 'test-template', variables: ['type', 'location', 'time'] },
      }),
    ).toEqual({
      channel: 'CONNECT_CALL',
      recipientRef: `contact:${CONTACT_ID}`,
      message: 'msg',
    });
  });

  describe('eVoice Staging contact', () => {
    const phone = '+84909998888';
    const job = makeJobRow({
      channel: 'CONNECT_CALL',
      emergency_contact_id: CONTACT_ID,
      zone_name: 'Phòng khách | tầng một',
    });
    const config = makeConfig({
      voiceProvider: 'evoice',
      evoiceTemplateId: 'test-template',
      evoiceTestPhone: phone,
      evoiceTestPhones: [phone],
    });
    const route = (destination = phone) =>
      makeClient([{ rows: [{ destination, topic_arn: null }] }]);

    it('authorizes template variables for the verified destination without Connect fields', async () => {
      const result = await readDelivery(route(), job, config);
      expect(result.recipientKey).toMatch(/^[a-f0-9]{64}$/);
      expect(result.delivery).toMatchObject({
        destination: phone,
        recipientRef: `contact:${CONTACT_ID}`,
        evoice: {
          templateId: 'test-template',
          variables: ['dấu hiệu té ngã', 'Phòng khách tầng một', expect.stringContaining('20:15')],
        },
      });
      expect(result.delivery).not.toHaveProperty('instanceId');
    });

    it('reads the personal phone registration for an opted-in household user', async () => {
      const client = route();
      const result = await readDelivery(
        client,
        {
          ...job,
          emergency_contact_id: null,
          recipient_registration_id: 'registration-one',
          cloud_contact_required: false,
        },
        config,
      );
      expect(result.delivery).toMatchObject({
        destination: phone,
        recipientRef: `user:${job.recipient_user_id}`,
      });
      expect(client.query).toHaveBeenCalledWith(
        expect.stringContaining('user_phone_alert_settings'),
        [job.recipient_user_id, job.camera_id, 'registration-one'],
      );
      const unavailable = await readDelivery(
        makeClient([{ rows: [] }]),
        {
          ...job,
          emergency_contact_id: null,
          recipient_registration_id: 'registration-one',
          cloud_contact_required: false,
        },
        config,
      );
      expect(unavailable.recipientKey).toBeNull();
    });

    it('uses the camera and a generic incident label when needed', async () => {
      const result = await readDelivery(
        route(),
        { ...job, event_type: 'ANOTHER_INCIDENT', zone_name: null },
        config,
      );
      expect(result.delivery.evoice?.variables.slice(0, 2)).toEqual([
        'cảnh báo cần kiểm tra',
        'Camera phòng khách',
      ]);
      const noLocation = await readDelivery(
        route(),
        { ...job, camera_name: null, zone_name: null },
        config,
      );
      expect(noLocation.delivery.evoice?.variables[1]).toBe('khu vực theo dõi');
    });

    it.each([
      ['production', phone, { environment: 'production' }, {}],
      ['unconfigured template', phone, { evoiceTemplateId: undefined }, {}],
      ['another mobile number', '+84905559999', {}, {}],
      ['emergency service number', '114', { evoiceTestPhone: '114' }, {}],
      ['non-contact recipient', phone, {}, { emergency_contact_id: null }],
      ['un-escalated event', phone, {}, { event_status: 'NOTIFIED' }],
    ] satisfies Array<[string, string, Partial<NotificationConfig>, Partial<ClaimJobRow>]>)(
      'does not authorize eVoice or fall back to Connect for %s',
      async (_scenario, destination, configOverride, jobOverride) => {
        const result = await readDelivery(
          route(destination),
          { ...job, ...jobOverride },
          { ...config, ...configOverride },
        );
        expect(result.recipientKey).toBeNull();
        expect(result.delivery).not.toHaveProperty('destination');
        expect(result.delivery).not.toHaveProperty('instanceId');
      },
    );
  });
});

describe('notification-claim (matchesJob & claimNotification)', () => {
  const req = {
    schemaVersion: 1 as const,
    claimId: NOTIFICATION_ID,
    eventId: EVENT_ID,
    expectedEventVersion: 3,
  };

  it('matchesJob validates driver, ids, owner, and channel', () => {
    const job = makeJobRow();
    expect(matchesJob(NOTIFICATION_ID, job)).toBe(true);
    expect(matchesJob(EVENT_ID, job)).toBe(false);
    expect(matchesJob(NOTIFICATION_ID, { ...job, delivery_driver: 'local' })).toBe(false);
    expect(matchesJob(NOTIFICATION_ID, { ...job, owner_user_id: 'other' })).toBe(false);
  });

  it('throws NotFoundException when job does not exist', async () => {
    const client = makeClient([{}, { rows: [] }]);
    await expect(claimNotification(client, makeConfig(), NOTIFICATION_ID, req)).rejects.toThrow(
      NotFoundException,
    );
  });

  it('throws ConflictException when request eventId or expectedEventVersion mismatches job', async () => {
    const client = makeClient([{}, { rows: [makeJobRow()] }]);
    await expect(
      claimNotification(client, makeConfig(), NOTIFICATION_ID, {
        ...req,
        expectedEventVersion: 99,
      }),
    ).rejects.toThrow(ConflictException);
  });

  it.each([
    ['SENT', 'ALREADY_SENT'],
    ['CONFIRMED', 'ALREADY_SENT'],
    ['FAILED', 'CANCELLED'],
  ] as const)('returns NO_OP %s -> %s', async (status, reason) => {
    const client = makeClient([{}, { rows: [makeJobRow({ status })] }, { rows: [] }, {}, {}]);
    const res = await claimNotification(client, makeConfig(), NOTIFICATION_ID, req);
    expect(res).toEqual({ notificationId: NOTIFICATION_ID, disposition: 'NO_OP', reason });
  });

  it('returns existing claim_reason as NO_OP without rewriting decisions', async () => {
    const client = makeClient([
      {},
      { rows: [makeJobRow({ claim_reason: 'CAP_EXCEEDED' })] },
      { rows: [] },
    ]);
    const res = await claimNotification(client, makeConfig(), NOTIFICATION_ID, req);
    expect(res).toEqual({
      notificationId: NOTIFICATION_ID,
      disposition: 'NO_OP',
      reason: 'CAP_EXCEEDED',
    });
  });

  it('returns NO_OP UNCERTAIN when attempt already has uncertain_at', async () => {
    const client = makeClient([
      {},
      { rows: [makeJobRow()] },
      { rows: [makeAttemptRow({ uncertain_at: new Date() })] },
      {},
      {},
    ]);
    const res = await claimNotification(client, makeConfig(), NOTIFICATION_ID, req);
    expect(res).toEqual({
      notificationId: NOTIFICATION_ID,
      disposition: 'NO_OP',
      reason: 'UNCERTAIN',
    });
  });

  it('throws BUSY ConflictException when cached_result exists with attempt', async () => {
    const client = makeClient([
      {},
      { rows: [makeJobRow({ cached_result: makeOutcomeEnvelope() })] },
      { rows: [makeAttemptRow()] },
    ]);
    await expect(claimNotification(client, makeConfig(), NOTIFICATION_ID, req)).rejects.toThrow(
      ConflictException,
    );
  });

  it('throws BUSY for live REAL attempt and marks UNCERTAIN for expired REAL attempt', async () => {
    const liveClient = makeClient([
      {},
      { rows: [makeJobRow()] },
      { rows: [makeAttemptRow({ mode: 'REAL', live: true })] },
    ]);
    await expect(claimNotification(liveClient, makeConfig(), NOTIFICATION_ID, req)).rejects.toThrow(
      ConflictException,
    );

    const expiredClient = makeClient([
      {},
      { rows: [makeJobRow()] },
      { rows: [makeAttemptRow({ mode: 'REAL', live: false })] },
      {},
      {},
      {},
    ]);
    const res = await claimNotification(expiredClient, makeConfig(), NOTIFICATION_ID, req);
    expect(res).toEqual({
      notificationId: NOTIFICATION_ID,
      disposition: 'NO_OP',
      reason: 'UNCERTAIN',
    });
  });

  it('returns NO_OP for driver mismatch, resolved event, stale version, owner/camera mismatch, and expired intent', async () => {
    // Driver mismatch
    const c1 = makeClient([
      {},
      { rows: [makeJobRow({ current_driver: 'local' })] },
      { rows: [] },
      {},
      {},
    ]);
    expect(await claimNotification(c1, makeConfig(), NOTIFICATION_ID, req)).toMatchObject({
      disposition: 'NO_OP',
      reason: 'CANCELLED',
    });

    // Resolved event
    const c2 = makeClient([
      {},
      { rows: [makeJobRow({ event_status: 'RESOLVED' })] },
      { rows: [] },
      {},
      {},
    ]);
    expect(await claimNotification(c2, makeConfig(), NOTIFICATION_ID, req)).toMatchObject({
      disposition: 'NO_OP',
      reason: 'RESOLVED',
    });

    // Stale version
    const c3 = makeClient([{}, { rows: [makeJobRow({ event_version: 4 })] }, { rows: [] }, {}, {}]);
    expect(await claimNotification(c3, makeConfig(), NOTIFICATION_ID, req)).toMatchObject({
      disposition: 'NO_OP',
      reason: 'STALE_VERSION',
    });

    // Owner/camera mismatch
    const c4 = makeClient([
      {},
      { rows: [makeJobRow({ current_owner: 'other-owner' })] },
      { rows: [] },
      {},
      {},
    ]);
    expect(await claimNotification(c4, makeConfig(), NOTIFICATION_ID, req)).toMatchObject({
      disposition: 'NO_OP',
      reason: 'CANCELLED',
    });

    // Expired intent
    const c5 = makeClient([{}, { rows: [makeJobRow({ expired: true })] }, { rows: [] }, {}, {}]);
    expect(await claimNotification(c5, makeConfig(), NOTIFICATION_ID, req)).toMatchObject({
      disposition: 'NO_OP',
      reason: 'EXPIRED',
    });
  });

  it('replays live DRY_RUN attempt for same claimId and throws BUSY for different claimId', async () => {
    const job = makeJobRow({ channel: 'SNS_SMS' });
    const cSame = makeClient([
      {},
      { rows: [job] },
      { rows: [makeAttemptRow({ mode: 'DRY_RUN', live: true, claim_id: NOTIFICATION_ID })] },
      { rows: [{ destination: '+84901234567', topic_arn: null }] },
    ]);
    const replayed = await claimNotification(cSame, makeConfig(), NOTIFICATION_ID, req);
    expect(replayed).toMatchObject({
      disposition: 'CLAIMED',
      mode: 'DRY_RUN',
      attemptId: ATTEMPT_ID,
    });

    const cDiff = makeClient([
      {},
      { rows: [job] },
      { rows: [makeAttemptRow({ mode: 'DRY_RUN', live: true, claim_id: 'other-claim' })] },
      { rows: [{ destination: '+84901234567', topic_arn: null }] },
    ]);
    await expect(claimNotification(cDiff, makeConfig(), NOTIFICATION_ID, req)).rejects.toThrow(
      ConflictException,
    );
  });

  it('enforces daily cap and cooldown on REAL claims, and creates attempt when within limits', async () => {
    const job = makeJobRow({ channel: 'SNS_SMS' });
    const route = { rows: [{ destination: '+84901234567', topic_arn: null }] };

    // Cap exceeded
    const cCap = makeClient([
      {},
      { rows: [job] },
      { rows: [] },
      route,
      {},
      { rows: [{ today: 5, retry_at: null }] },
      {},
      {},
    ]);
    expect(await claimNotification(cCap, makeConfig({ cap: 5 }), NOTIFICATION_ID, req)).toEqual({
      notificationId: NOTIFICATION_ID,
      disposition: 'NO_OP',
      reason: 'CAP_EXCEEDED',
    });

    // Cooldown active -> BUSY
    const cCool = makeClient([
      {},
      { rows: [job] },
      { rows: [] },
      route,
      {},
      { rows: [{ today: 1, retry_at: new Date('2099-01-01T00:05:00.000Z') }] },
    ]);
    await expect(claimNotification(cCool, makeConfig(), NOTIFICATION_ID, req)).rejects.toThrow(
      ConflictException,
    );

    // Within limits -> CLAIMED REAL
    const created = makeAttemptRow({ mode: 'REAL', channel: 'SNS_SMS' });
    const cOk = makeClient([
      {},
      { rows: [job] },
      { rows: [] },
      route,
      {},
      { rows: [{ today: 0, retry_at: null }] },
      { rows: [created] },
    ]);
    const claimed = await claimNotification(cOk, makeConfig(), NOTIFICATION_ID, req);
    expect(claimed).toMatchObject({
      disposition: 'CLAIMED',
      mode: 'REAL',
      attemptId: ATTEMPT_ID,
      delivery: expect.objectContaining({ destination: '+84901234567' }),
    });

    // Insert conflict (no row returned) -> ConflictException
    const cConflict = makeClient([
      {},
      { rows: [job] },
      { rows: [] },
      route,
      {},
      { rows: [{ today: 0, retry_at: null }] },
      { rows: [] },
    ]);
    await expect(claimNotification(cConflict, makeConfig(), NOTIFICATION_ID, req)).rejects.toThrow(
      ConflictException,
    );
  });

  it('creates DRY_RUN claim with BLOCKED_PROVIDER when route is missing', async () => {
    const job = makeJobRow({ channel: 'SNS_SMS' });
    const created = makeAttemptRow({
      mode: 'DRY_RUN',
      channel: 'SNS_SMS',
      blocked_provider: true,
    });
    const client = makeClient([
      {},
      { rows: [job] },
      { rows: [] },
      { rows: [] }, // no route
      { rows: [created] },
    ]);
    const res = await claimNotification(client, makeConfig(), NOTIFICATION_ID, req);
    expect(res).toMatchObject({
      disposition: 'CLAIMED',
      mode: 'DRY_RUN',
      reason: 'BLOCKED_PROVIDER',
    });
  });

  it('persists an eVoice result reservation only for a real authorized call', async () => {
    const number = '+84901234567';
    const job = makeJobRow({ channel: 'CONNECT_CALL', emergency_contact_id: CONTACT_ID });
    const config = makeConfig({
      voiceProvider: 'evoice',
      evoiceTemplateId: 'template',
      evoiceTestPhones: [number],
    });
    const c = makeClient([
      {},
      { rows: [job] },
      { rows: [] },
      { rows: [{ destination: number, topic_arn: null }] },
      {},
      { rows: [{ today: 0, retry_at: null }] },
      { rows: [makeAttemptRow({ channel: 'CONNECT_CALL' })] },
      {},
    ]);
    expect(await claimNotification(c, config, NOTIFICATION_ID, req)).toMatchObject({
      mode: 'REAL',
    });
    expect(c.query).toHaveBeenLastCalledWith(
      expect.stringContaining('INSERT INTO evoice_call_results'),
      [NOTIFICATION_ID],
    );
  });
});

describe('NotificationCloudService', () => {
  function createService(
    env: Record<string, string | undefined> = {},
    dbOverrides: Partial<DatabaseService> = {},
  ) {
    const config = new ConfigService({
      NOTIFICATION_DRIVER: 'sqs',
      AWS_REGION: 'ap-southeast-1',
      APP_ENV: 'staging',
      NOTIFICATION_DRY_RUN: 'false',
      SNS_EMAIL_TOPIC_PREFIX_ARN: TOPIC_PREFIX,
      SNS_TOPIC_ARN: TOPIC,
      STORAGE_PROVIDER: 's3',
      S3_BUCKET: 'argusai-staging-media',
      WEB_ORIGIN: 'https://staging.argusai.test',
      ...env,
    });
    const db = {
      query: jest.fn(),
      transaction: jest.fn(),
      ...dbOverrides,
    } as unknown as DatabaseService & { query: jest.Mock; transaction: jest.Mock };
    return { service: new NotificationCloudService(config, db), db };
  }

  it('enqueuePersonalIntents returns false when channel does not use personal settings and enqueues each recipient when enabled', async () => {
    const { service } = createService();
    const client = makeClient([]);
    expect(
      await service.enqueuePersonalIntents(client, {
        eventId: EVENT_ID,
        channel: 'SNS_SMS',
        status: 'PENDING',
        escalationLevel: 2,
      }),
    ).toBe(false);

    const enqueueSpy = jest.spyOn(service, 'enqueueIntent').mockResolvedValue();
    const clientWithRows = makeClient([{ rows: [{ id: NOTIFICATION_ID }] }]);
    expect(
      await service.enqueuePersonalIntents(clientWithRows, {
        eventId: EVENT_ID,
        channel: 'SNS_EMAIL',
        status: 'PENDING',
        escalationLevel: 1,
      }),
    ).toBe(true);
    expect(enqueueSpy).toHaveBeenCalledWith(clientWithRows, NOTIFICATION_ID);
  });

  it('enqueueIntent handles local mode, missing intent, driver mismatch, automaticContact, and enqueueNotification', async () => {
    const { service: localService } = createService({
      NOTIFICATION_DRIVER: 'local',
      SNS_EMAIL_TOPIC_PREFIX_ARN: undefined,
    });
    const cLocal = makeClient([]);
    await localService.enqueueIntent(cLocal, NOTIFICATION_ID);
    expect(cLocal.query).not.toHaveBeenCalled();

    const { service } = createService();
    // Missing intent
    await service.enqueueIntent(makeClient([{ rows: [] }]), NOTIFICATION_ID);

    // Driver mismatch
    const cMismatch = makeClient([
      {
        rows: [
          {
            notificationId: NOTIFICATION_ID,
            eventId: EVENT_ID,
            ownerScopeId: OWNER_ID,
            expectedEventVersion: 1,
            channel: 'SNS_EMAIL',
            driver: 'local',
          },
        ],
      },
    ]);
    await expect(service.enqueueIntent(cMismatch, NOTIFICATION_ID)).rejects.toThrow(
      'Notification driver differs from the database',
    );

    // Happy path with automaticContact=true
    const cOk = makeClient([
      {
        rows: [
          {
            notificationId: NOTIFICATION_ID,
            eventId: EVENT_ID,
            ownerScopeId: OWNER_ID,
            expectedEventVersion: 1,
            channel: 'CONNECT_CALL',
            driver: 'sqs',
          },
        ],
      },
      {}, // UPDATE emergency_contact_id
      { rows: [{ id: NOTIFICATION_ID }], rowCount: 1 }, // INSERT cloud_jobs
      {}, // UPDATE delivery_driver
    ]);
    await service.enqueueIntent(cOk, NOTIFICATION_ID, true);
    expect(cOk.query).toHaveBeenCalledTimes(4);

    // enqueueNotification rejects when local driver or insert rowCount !== 1
    await expect(
      localService.enqueueNotification(makeClient([]), {
        notificationId: NOTIFICATION_ID,
        eventId: EVENT_ID,
        ownerScopeId: OWNER_ID,
        expectedEventVersion: 1,
        channel: 'SNS_EMAIL',
      }),
    ).rejects.toThrow('Notification SQS transport not enabled');

    await expect(
      service.enqueueNotification(makeClient([{ rows: [], rowCount: 0 }]), {
        notificationId: NOTIFICATION_ID,
        eventId: EVENT_ID,
        ownerScopeId: OWNER_ID,
        expectedEventVersion: 1,
        channel: 'SNS_EMAIL',
      }),
    ).rejects.toThrow('Notification intent owner, channel or version mismatch');
  });

  it('context returns envelope and cached_result or throws NotFoundException', async () => {
    const { service, db } = createService();
    const job = makeJobRow();
    db.query.mockResolvedValueOnce({ rows: [job] });
    expect(await service.context(NOTIFICATION_ID)).toEqual({
      envelope: job.envelope,
      cached_result: null,
    });

    db.query.mockResolvedValueOnce({ rows: [] });
    await expect(service.context(NOTIFICATION_ID)).rejects.toThrow(NotFoundException);
  });

  it('enqueues three independent eVoice jobs without waiting for a provider result', async () => {
    const { service } = createService({
      NOTIFICATION_VOICE_PROVIDER: 'evoice',
      EVOICE_TEST_PHONES: '+84901234567,+84901234568,+84901234569',
    });
    const payload = {
      notificationId: NOTIFICATION_ID,
      eventId: EVENT_ID,
      ownerScopeId: OWNER_ID,
      expectedEventVersion: 1,
      channel: 'CONNECT_CALL' as const,
    };
    const c = makeClient([
      { rows: [{ ...payload, driver: 'sqs' }] },
      { rows: [{ id: CONTACT_ID }, { id: 'second' }, { id: 'third' }] },
      {},
      { rows: [{ id: 'job2' }, { id: 'job3' }] },
    ]);
    const enqueue = jest.spyOn(service, 'enqueueNotification').mockResolvedValue(undefined);
    await service.enqueueIntent(c, NOTIFICATION_ID, true);
    expect(enqueue.mock.calls.map(([, row]) => row.notificationId)).toEqual([
      NOTIFICATION_ID,
      'job2',
      'job3',
    ]);
  });

  it('cacheResult validates contract/path, checks collision, caches first writer, and rejects conflicting second writer', async () => {
    const { service, db } = createService();
    const outcome = makeOutcomeEnvelope();

    // Invalid contract
    await expect(service.cacheResult(NOTIFICATION_ID, { bad: true })).rejects.toThrow(
      BadRequestException,
    );
    // Wrong envelope type
    await expect(service.cacheResult(NOTIFICATION_ID, makeJobRow().envelope)).rejects.toThrow(
      BadRequestException,
    );
    // Path mismatch
    await expect(service.cacheResult(EVENT_ID, outcome)).rejects.toThrow(BadRequestException);

    // Cache success
    const cCache = makeClient([
      { rows: [makeJobRow()] },
      { rows: [makeAttemptRow()] },
      {}, // advisory lock
      { rows: [{ collision: false }] },
      {}, // UPDATE cached_result
    ]);
    db.transaction.mockImplementationOnce(async (fn) => fn(cCache));
    expect(await service.cacheResult(NOTIFICATION_ID, outcome)).toEqual(outcome);

    // Idempotent replay when identical cached_result already exists
    const cSame = makeClient([
      { rows: [makeJobRow({ cached_result: outcome })] },
      { rows: [makeAttemptRow()] },
    ]);
    db.transaction.mockImplementationOnce(async (fn) => fn(cSame));
    expect(await service.cacheResult(NOTIFICATION_ID, outcome)).toEqual(outcome);

    // Collision -> ConflictException
    const cCollision = makeClient([
      { rows: [makeJobRow()] },
      { rows: [makeAttemptRow()] },
      {},
      { rows: [{ collision: true }] },
    ]);
    db.transaction.mockImplementationOnce(async (fn) => fn(cCollision));
    await expect(service.cacheResult(NOTIFICATION_ID, outcome)).rejects.toThrow(ConflictException);
  });

  it('applyResult enforces exact match with cached_result and applies ACCEPTED and DUPLICATE outcomes', async () => {
    const { service, db } = createService();
    const outcome = makeOutcomeEnvelope();

    // Missing cached_result -> ConflictException
    const cNoCache = makeClient([{ rows: [makeJobRow()] }, { rows: [makeAttemptRow()] }]);
    db.transaction.mockImplementationOnce(async (fn) => fn(cNoCache));
    await expect(service.applyResult(outcome)).rejects.toThrow(ConflictException);

    // First apply -> ACCEPTED
    const cAccept = makeClient([
      { rows: [makeJobRow({ cached_result: outcome })] },
      { rows: [makeAttemptRow()] },
      { rows: [{ id: OUTCOME_ID }], rowCount: 1 }, // receipt insert
      {}, // outcome insert
      {}, // notification update
    ]);
    db.transaction.mockImplementationOnce(async (fn) => fn(cAccept));
    expect(await service.applyResult(outcome)).toEqual({
      outcomeId: OUTCOME_ID,
      disposition: 'ACCEPTED',
    });

    // Duplicate identical receipt -> DUPLICATE
    const cDup = makeClient([
      { rows: [makeJobRow({ cached_result: outcome })] },
      { rows: [makeAttemptRow()] },
      { rows: [], rowCount: 0 }, // receipt conflict
      { rows: [{ identical: true }] },
    ]);
    db.transaction.mockImplementationOnce(async (fn) => fn(cDup));
    expect(await service.applyResult(outcome)).toEqual({
      outcomeId: OUTCOME_ID,
      disposition: 'DUPLICATE',
    });

    // Duplicate non-identical receipt -> ConflictException
    const cBadDup = makeClient([
      { rows: [makeJobRow({ cached_result: outcome })] },
      { rows: [makeAttemptRow()] },
      { rows: [], rowCount: 0 },
      { rows: [{ identical: false }] },
    ]);
    db.transaction.mockImplementationOnce(async (fn) => fn(cBadDup));
    await expect(service.applyResult(outcome)).rejects.toThrow(ConflictException);
  });

  it('binds an accepted outbound call ID to its reserved eVoice result', async () => {
    const { service, db } = createService();
    const accepted = makeOutcomeEnvelope({ providerId: 'call-42' });
    const c = makeClient([
      { rows: [makeJobRow({ channel: 'CONNECT_CALL', cached_result: accepted })] },
      { rows: [makeAttemptRow({ channel: 'CONNECT_CALL' })] },
      { rows: [{ id: OUTCOME_ID }], rowCount: 1 },
      {},
      {},
      {},
    ]);
    db.transaction.mockImplementationOnce(async (fn) => fn(c));
    await expect(service.applyResult(accepted)).resolves.toMatchObject({ disposition: 'ACCEPTED' });
    expect(c.query).toHaveBeenLastCalledWith(
      expect.stringContaining('UPDATE evoice_call_results'),
      [NOTIFICATION_ID, 'call-42'],
    );
  });

  it('submitOutcome handles HTTP fallback, UNCERTAIN attempt marking, and safe error codes', async () => {
    const { service, db } = createService({ STORAGE_PROVIDER: 'minio' });
    const uncertain = makeOutcomeEnvelope({
      status: 'UNCERTAIN',
      providerCalled: true,
      providerId: null,
      reason: 'PROVIDER_CALL_UNCERTAIN',
    });

    const cUncertain = makeClient([
      { rows: [makeJobRow()] },
      { rows: [makeAttemptRow()] },
      {}, // advisory lock
      { rows: [{ collision: false }] },
      {}, // cache update
      { rows: [{ id: OUTCOME_ID }], rowCount: 1 }, // receipt
      {}, // outcome
      {}, // notification update
      {}, // uncertain_at update
    ]);
    db.transaction.mockImplementationOnce(async (fn) => fn(cUncertain));
    expect(await service.submitOutcome(NOTIFICATION_ID, uncertain.payload)).toEqual({
      outcomeId: OUTCOME_ID,
      disposition: 'ACCEPTED',
    });

    // Safe error code (FAILED + LEASE_EXPIRED) preserving canonical cached envelope
    const failed = makeOutcomeEnvelope({
      status: 'FAILED',
      providerCalled: false,
      providerId: null,
      reason: 'LEASE_EXPIRED',
    });
    const cFailed = makeClient([
      { rows: [makeJobRow({ cached_result: failed })] },
      { rows: [makeAttemptRow()] },
      { rows: [{ id: OUTCOME_ID }], rowCount: 1 },
      {},
      {},
    ]);
    db.transaction.mockImplementationOnce(async (fn) => fn(cFailed));
    expect(await service.submitOutcome(NOTIFICATION_ID, failed.payload)).toEqual({
      outcomeId: OUTCOME_ID,
      disposition: 'ACCEPTED',
    });
  });

  it('lockOutcomeJob rejects missing job, mismatched job, or invalid attempt/provider combinations', async () => {
    const { service, db } = createService();
    const outcome = makeOutcomeEnvelope();

    // Missing job
    db.transaction.mockImplementationOnce(async (fn) => fn(makeClient([{ rows: [] }])));
    await expect(service.cacheResult(NOTIFICATION_ID, outcome)).rejects.toThrow(NotFoundException);

    // DRY_RUN attempt claiming providerCalled=true -> mismatch
    const cDryRunViolation = makeClient([
      { rows: [makeJobRow()] },
      { rows: [makeAttemptRow({ mode: 'DRY_RUN' })] },
    ]);
    db.transaction.mockImplementationOnce(async (fn) => fn(cDryRunViolation));
    await expect(service.cacheResult(NOTIFICATION_ID, outcome)).rejects.toThrow(ConflictException);
  });
});
