import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import type { DatabaseService } from '../../../src/database/database.service';
import type { EscalationEngineService } from '../../../src/escalation/escalation-engine.service';
import {
  NotificationsRepository,
  type TelegramNotificationJob,
} from '../../../src/notifications/notifications.repository';
import {
  TelegramCallbackService,
  parseCallbackData,
} from '../../../src/notifications/telegram/telegram-callback.service';
import { TelegramWebhookController } from '../../../src/notifications/telegram/telegram-webhook.controller';
import { TelegramWebhookRepository } from '../../../src/notifications/telegram/telegram-webhook.repository';
import type { TelegramWebhookService } from '../../../src/notifications/telegram/telegram-webhook.service';
import { TelegramWorkConfig } from '../../../src/notifications/telegram/telegram-work.config';
import {
  TelegramWorkRepository,
  type TelegramEditJob,
  type TelegramInboxJob,
} from '../../../src/notifications/telegram/telegram-work.repository';
import type { WellnessService } from '../../../src/wellness/wellness.service';

describe('NotificationsRepository', () => {
  const client = { query: jest.fn() };
  const db = {
    query: jest.fn(),
    transaction: jest.fn(async (fn) => fn(client)),
  } as unknown as DatabaseService & { query: jest.Mock; transaction: jest.Mock };
  const repo = new NotificationsRepository(db);

  const sampleJob: TelegramNotificationJob = {
    id: 'notif-1',
    eventId: 'evt-1',
    leaseToken: 'lease-1',
    attemptCount: 1,
    maxAttempts: 4,
    escalationLevel: 0,
    status: 'NOTIFIED',
    correlationId: 'corr-1',
    chatId: '12345',
    groupChatId: '-10099',
    groupAlertsEnabled: true,
    telegramUserId: 'tg-1',
    telegramLinkedAt: new Date(),
    recipientActive: true,
    eventType: 'FALL_DETECTED',
    cameraName: 'Living Room',
    zoneName: 'Sofa',
    detectedAt: new Date('2026-12-06T00:00:00.000Z'),
    timezone: 'Asia/Ho_Chi_Minh',
    snapshotKey: 'snap.jpg',
    snapshotProvider: 'S3',
  };

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('claimTelegramBatch claims jobs without scope and with scoped advisory lock', async () => {
    const row = {
      id: 'notif-1',
      event_id: 'evt-1',
      lease_token: 'lease-1',
      attempt_count: 1,
      max_attempts: 4,
      escalation_level: 0,
      status: 'NOTIFIED',
      correlation_id: 'corr-1',
      telegram_chat_id: '12345',
      telegram_group_chat_id: null,
      telegram_group_alerts_enabled: null,
      telegram_user_id: 'tg-1',
      telegram_linked_at: new Date(),
      is_active: true,
      event_type: 'FALL_DETECTED',
      camera_name: 'Cam 1',
      zone_name: null,
      detected_at: new Date(),
      timezone: 'Asia/Ho_Chi_Minh',
      object_key: 'snap.jpg',
      storage_provider: 'S3',
    };
    client.query.mockResolvedValueOnce({}).mockResolvedValueOnce({ rows: [row] });
    const unscoped = await repo.claimTelegramBatch(5, 60);
    expect(unscoped).toHaveLength(1);
    expect(unscoped[0].groupAlertsEnabled).toBe(true);

    client.query
      .mockResolvedValueOnce({}) // advisory lock
      .mockResolvedValueOnce({}) // lease exhaustion cleanup
      .mockResolvedValueOnce({ rows: [row] });
    const scoped = await repo.claimTelegramBatch(5, 60, 4, {
      recipientUserId: 'u-1',
      cameraId: 'c-1',
      createdAfter: '2026-12-06T00:00:00.000Z',
      until: '2026-12-06T01:00:00.000Z',
      maxAttempts: 2,
    });
    expect(scoped).toHaveLength(1);
    expect(client.query).toHaveBeenCalledWith(
      expect.stringContaining('pg_advisory_xact_lock'),
      expect.any(Array),
    );
  });

  it('findSnapshot and findFireSnapshotMetadata return values or null', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ object_key: 'a.jpg', storage_provider: 'S3' }] });
    expect(await repo.findSnapshot('evt-1')).toEqual({ key: 'a.jpg', provider: 'S3' });
    db.query.mockResolvedValueOnce({ rows: [] });
    expect(await repo.findSnapshot('evt-1')).toBeNull();

    db.query.mockResolvedValueOnce({ rows: [{ metadata: { box: [1, 2] } }] });
    expect(await repo.findFireSnapshotMetadata('evt-1', 'a.jpg')).toEqual({ box: [1, 2] });
    db.query.mockResolvedValueOnce({ rows: [] });
    expect(await repo.findFireSnapshotMetadata('evt-1', 'a.jpg')).toBeNull();
  });

  it('eventAllowsDelivery checks status, escalationLevel, and fire evidence', async () => {
    db.query.mockResolvedValueOnce({
      rows: [{ status: 'NOTIFIED', event_type: 'FALL_DETECTED', ai_results: [] }],
    });
    expect(await repo.eventAllowsDelivery('evt-1', 0)).toBe(true);

    db.query.mockResolvedValueOnce({
      rows: [{ status: 'ESCALATED', event_type: 'FALL_DETECTED', ai_results: [] }],
    });
    expect(await repo.eventAllowsDelivery('evt-1', 0)).toBe(false);

    db.query.mockResolvedValueOnce({
      rows: [{ status: 'ESCALATED', event_type: 'FALL_DETECTED', ai_results: [] }],
    });
    expect(await repo.eventAllowsDelivery('evt-1', 1)).toBe(true);

    db.query.mockResolvedValueOnce({
      rows: [{ status: 'NOTIFIED', event_type: 'FIRE_SMOKE_DETECTED', ai_results: [] }],
    });
    expect(await repo.eventAllowsDelivery('evt-1', 0)).toBe(false);
  });

  it('markSent handles normal events, invalid lease, and WELLNESS_TIMEOUT deadline update', async () => {
    // Invalid lease
    client.query
      .mockResolvedValueOnce({ rows: [{ event_type: 'FALL_DETECTED', status: 'NOTIFIED' }] })
      .mockResolvedValueOnce({ rowCount: 0, rows: [] });
    await expect(repo.markSent(sampleJob, '12345', 'm-1')).rejects.toThrow(
      'Telegram notification lease is no longer valid.',
    );

    // WELLNESS_TIMEOUT level 0 with NOTIFIED status updates deadline & outbox
    client.query.mockClear();
    const sentAt = new Date();
    const deadlineAt = new Date(sentAt.getTime() + 60_000);
    client.query
      .mockResolvedValueOnce({ rows: [{ event_type: 'WELLNESS_TIMEOUT', status: 'NOTIFIED' }] })
      .mockResolvedValueOnce({ rowCount: 1, rows: [{ sent_at: sentAt }] })
      .mockResolvedValueOnce({ rows: [{ id: 'run-1' }] })
      .mockResolvedValueOnce({ rows: [{ confirmation_deadline_at: deadlineAt }] })
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});
    await repo.markSent(
      { ...sampleJob, eventType: 'WELLNESS_TIMEOUT', escalationLevel: 0 },
      '12345',
      'm-2',
      'TEXT',
      'Are you ok?',
    );
    expect(client.query).toHaveBeenCalledTimes(6);

    // WELLNESS_TIMEOUT when already RESOLVED exits early after lock
    client.query
      .mockResolvedValueOnce({ rows: [{ event_type: 'WELLNESS_TIMEOUT', status: 'RESOLVED' }] })
      .mockResolvedValueOnce({ rowCount: 1, rows: [{ sent_at: sentAt }] })
      .mockResolvedValueOnce({ rows: [{ id: 'run-1' }] });
    await repo.markSent(
      { ...sampleJob, eventType: 'WELLNESS_TIMEOUT', escalationLevel: 0 },
      '12345',
      'm-3',
    );
  });

  it('markSkipped and markFailed update notification rows', async () => {
    db.query.mockResolvedValue({});
    await repo.markSkipped(sampleJob);
    await repo.markFailed(sampleJob, 'TELEGRAM_429', new Date());
    expect(db.query).toHaveBeenCalledTimes(2);
  });
});

describe('TelegramCallbackService & parseCallbackData', () => {
  const notifId = '11111111-2222-3333-4444-555555555555';
  const compact = notifId.replaceAll('-', '');

  it('parseCallbackData parses valid ok/help tokens and rejects malformed strings', () => {
    expect(parseCallbackData(`cf:${compact}:ok`)).toEqual({
      notificationId: notifId,
      response: 'IM_OK',
    });
    expect(parseCallbackData(`cf:${compact}:help`)).toEqual({
      notificationId: notifId,
      response: 'NEED_HELP',
    });
    expect(parseCallbackData('invalid')).toBeNull();
    expect(parseCallbackData(null)).toBeNull();
  });

  const repository = { findCallbackTarget: jest.fn() } as unknown as TelegramWorkRepository & {
    findCallbackTarget: jest.Mock;
  };
  const engine = { confirmInitial: jest.fn() } as unknown as EscalationEngineService & {
    confirmInitial: jest.Mock;
  };
  const events = { publishCommittedUpdate: jest.fn() };
  const wellness = { confirmCheck: jest.fn() } as unknown as WellnessService & {
    confirmCheck: jest.Mock;
  };
  const config = { callbackTtlSeconds: 3600 } as TelegramWorkConfig;
  const service = new TelegramCallbackService(repository, engine, config, events, wellness);

  const baseCb = {
    kind: 'CALLBACK' as const,
    updateId: 101,
    callbackId: 'cb-1',
    actorId: 'tg-actor-1',
    chatId: '-10055',
    messageId: '77',
    data: `cf:${compact}:ok`,
  };

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('returns invalid button message when data/chatId/messageId missing', async () => {
    expect(await service.confirm({ ...baseCb, data: 'bad' })).toContain('không hợp lệ');
    expect(await service.confirm({ ...baseCb, chatId: null })).toContain('không hợp lệ');
  });

  it('returns unauthorized message when callback target is not found', async () => {
    repository.findCallbackTarget.mockResolvedValueOnce(null);
    expect(await service.confirm(baseCb)).toContain('không có quyền');
  });

  it('routes wellness callback to WellnessService and publishes committed update', async () => {
    repository.findCallbackTarget.mockResolvedValueOnce({
      eventId: 'evt-w1',
      actorUserId: 'res-1',
      wellnessCheckId: 'chk-1',
    });
    wellness.confirmCheck.mockResolvedValueOnce({});
    events.publishCommittedUpdate.mockResolvedValueOnce(undefined);

    const msg = await service.confirm(baseCb);
    expect(msg).toBe('Đã xác nhận bạn an toàn.');
    expect(wellness.confirmCheck).toHaveBeenCalledTimes(1);
    expect(events.publishCommittedUpdate).toHaveBeenCalledWith('evt-w1');
  });

  it('routes normal incident callback to EscalationEngineService for NEED_HELP', async () => {
    repository.findCallbackTarget.mockResolvedValueOnce({
      eventId: 'evt-1',
      actorUserId: 'cg-1',
    });
    engine.confirmInitial.mockResolvedValueOnce({});
    events.publishCommittedUpdate.mockResolvedValueOnce(undefined);

    const msg = await service.confirm({ ...baseCb, data: `cf:${compact}:help` });
    expect(msg).toBe('Đã ghi nhận yêu cầu giúp đỡ.');
    expect(engine.confirmInitial).toHaveBeenCalledTimes(1);
  });

  it('handles ConflictException, ForbiddenException, NotFoundException, and rethrows unknown errors', async () => {
    repository.findCallbackTarget.mockResolvedValue({ eventId: 'evt-1', actorUserId: 'cg-1' });

    engine.confirmInitial.mockRejectedValueOnce(new ConflictException('already'));
    expect(await service.confirm(baseCb)).toContain('đã được xử lý');
    expect(events.publishCommittedUpdate).toHaveBeenCalledWith('evt-1');

    engine.confirmInitial.mockRejectedValueOnce(new ForbiddenException('expired'));
    expect(await service.confirm(baseCb)).toContain('hết hạn');

    engine.confirmInitial.mockRejectedValueOnce(new NotFoundException('gone'));
    expect(await service.confirm(baseCb)).toContain('hết hạn');

    engine.confirmInitial.mockRejectedValueOnce(new Error('db down'));
    await expect(service.confirm(baseCb)).rejects.toThrow('db down');
  });
});

describe('TelegramWorkRepository, TelegramWebhookRepository & TelegramWebhookController', () => {
  const client = { query: jest.fn() };
  const db = {
    query: jest.fn(),
    transaction: jest.fn(async (fn) => fn(client)),
  } as unknown as DatabaseService & { query: jest.Mock; transaction: jest.Mock };
  const workRepo = new TelegramWorkRepository(db);
  const webhookRepo = new TelegramWebhookRepository(db);

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('TelegramWorkRepository covers callback target, inbox lifecycle, and edit lifecycle', async () => {
    db.query.mockResolvedValueOnce({
      rows: [{ event_id: 'e1', user_id: 'u1', wellness_check_id: 'w1' }],
    });
    expect(await workRepo.findCallbackTarget('n1', 'tg1')).toEqual({
      eventId: 'e1',
      actorUserId: 'u1',
      wellnessCheckId: 'w1',
    });
    db.query.mockResolvedValueOnce({ rows: [] });
    expect(await workRepo.findCallbackTarget('n1', 'tg1')).toBeNull();

    const inboxJob: TelegramInboxJob = {
      update_id: '10',
      update_body: { kind: 'IGNORED', updateId: 10 },
      attempt_count: 1,
      lease_token: 'lt-1',
      outcome: null,
    };
    db.query.mockResolvedValueOnce({}).mockResolvedValueOnce({ rows: [inboxJob] });
    expect(await workRepo.claimInbox(60, 5)).toEqual(inboxJob);

    db.query.mockResolvedValueOnce({ rowCount: 1 });
    await workRepo.saveOutcome(inboxJob, 'OK');
    db.query.mockResolvedValueOnce({ rowCount: 0 });
    await expect(workRepo.saveOutcome(inboxJob, 'OK')).rejects.toThrow('hết hiệu lực');

    db.query.mockResolvedValue({});
    await workRepo.finishInbox(inboxJob);
    await workRepo.retryInbox(inboxJob, 'ERR', 10, false);
    await workRepo.retryInbox(inboxJob, 'ERR', 10, true);
    await workRepo.enqueueEdits(20);

    const editJob: TelegramEditJob = {
      notification_id: 'n1',
      attempt_count: 1,
      lease_token: 'lt-2',
      provider_chat_id: '123',
      provider_message_id: '456',
      telegram_message_kind: 'TEXT',
      telegram_message_text: 'Alert',
      full_name: 'Sy',
      responded_at: new Date(),
      response: 'IM_OK',
      timezone: 'Asia/Ho_Chi_Minh',
    };
    db.query.mockResolvedValueOnce({}).mockResolvedValueOnce({ rows: [editJob] });
    expect(await workRepo.claimEdit(60, 5)).toEqual(editJob);

    client.query.mockResolvedValueOnce({ rowCount: 1 }).mockResolvedValueOnce({});
    await workRepo.finishEdit(editJob);
    expect(client.query).toHaveBeenCalledTimes(2);

    db.query.mockResolvedValue({});
    await workRepo.retryEdit(editJob, 'TELEGRAM_429', 30, false);
    await workRepo.retryEdit(editJob, 'FATAL', 0, true);
  });

  it('TelegramWebhookRepository handles store (new, duplicate, conflict), markProcessed, and isProcessed', async () => {
    db.query.mockResolvedValueOnce({ rowCount: 1 });
    expect(await webhookRepo.store(1, { kind: 'IGNORED' })).toBe(true);

    db.query
      .mockResolvedValueOnce({ rowCount: 0 })
      .mockResolvedValueOnce({ rows: [{ same_payload: true }] });
    expect(await webhookRepo.store(1, { kind: 'IGNORED' })).toBe(false);

    db.query
      .mockResolvedValueOnce({ rowCount: 0 })
      .mockResolvedValueOnce({ rows: [{ same_payload: false }] });
    await expect(webhookRepo.store(1, { kind: 'DIFF' })).rejects.toThrow(ConflictException);

    db.query.mockResolvedValueOnce({});
    await webhookRepo.markProcessed(1);

    db.query.mockResolvedValueOnce({ rows: [{ status: 'PROCESSED' }] });
    expect(await webhookRepo.isProcessed(1)).toBe(true);
    db.query.mockResolvedValueOnce({ rows: [] });
    expect(await webhookRepo.isProcessed(2)).toBe(false);
  });

  it('TelegramWebhookController delegates receive() to TelegramWebhookService', async () => {
    const webhookService = {
      receive: jest.fn().mockResolvedValue({ ok: true as const }),
    } as unknown as TelegramWebhookService & { receive: jest.Mock };
    const controller = new TelegramWebhookController(webhookService);
    expect(await controller.receive({ update_id: 99 })).toEqual({ ok: true });
    expect(webhookService.receive).toHaveBeenCalledWith({ update_id: 99 });
  });
});
