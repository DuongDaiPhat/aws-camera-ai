import type { Pool, PoolClient } from 'pg';
import {
  EscalationRepository,
  EventNotFoundError,
  EventVersionConflictError,
  type EventRecord,
} from '../../../src/escalation/escalation.repository';
import type { NotificationCloudService } from '../../../src/notification-cloud/notification-cloud.service';

function makeEvent(overrides: Partial<EventRecord> = {}): EventRecord {
  return {
    id: 'evt-1',
    event_type: 'FALL_DETECTED',
    status: 'NOTIFIED',
    priority: 'P0',
    confidence: '0.92',
    ai_label: 'fall',
    ai_results: [],
    version: 2,
    detected_at: new Date('2026-12-06T00:00:00.000Z'),
    escalation_deadline_at: new Date('2026-12-06T00:02:00.000Z'),
    notified_at: new Date('2026-12-06T00:00:05.000Z'),
    escalated_at: null,
    resolved_at: null,
    closed_at: null,
    rule_snapshot: null,
    triggering_results: [],
    ...overrides,
  };
}

describe('EscalationRepository', () => {
  const client = { query: jest.fn() } as unknown as PoolClient & { query: jest.Mock };
  const pool = { connect: jest.fn().mockResolvedValue(client) } as unknown as Pool & {
    connect: jest.Mock;
  };
  const notificationCloud = {
    enqueuePersonalIntents: jest.fn(),
    enqueueIntent: jest.fn(),
  } as unknown as NotificationCloudService & {
    enqueuePersonalIntents: jest.Mock;
    enqueueIntent: jest.Mock;
  };
  const repo = new EscalationRepository(pool, notificationCloud);

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('constructs custom domain errors with default messages', () => {
    expect(new EventNotFoundError().name).toBe('EventNotFoundError');
    expect(new EventVersionConflictError().name).toBe('EventVersionConflictError');
  });

  it('getPoolClient connects to pool', async () => {
    expect(await repo.getPoolClient()).toBe(client);
    expect(pool.connect).toHaveBeenCalledTimes(1);
  });

  it('findEventForUpdate returns row or null', async () => {
    const evt = makeEvent();
    client.query.mockResolvedValueOnce({ rows: [evt] });
    expect(await repo.findEventForUpdate(client, 'evt-1')).toEqual(evt);

    client.query.mockResolvedValueOnce({ rows: [] });
    expect(await repo.findEventForUpdate(client, 'evt-missing')).toBeNull();
  });

  it('updateEventStatus updates fields and throws EventVersionConflictError on stale version', async () => {
    const updated = makeEvent({ status: 'ESCALATED', version: 3 });
    client.query.mockResolvedValueOnce({ rows: [updated] });
    const res = await repo.updateEventStatus(client, 'evt-1', 2, {
      status: 'ESCALATED',
      priority: 'P0',
      notifiedAt: new Date(),
      escalationDeadlineAt: null,
      escalatedAt: new Date(),
      resolvedAt: undefined,
      closedAt: undefined,
      ruleSnapshot: { t_low: 0.7 },
      triggeringResults: [{ model: 'fall' }],
    });
    expect(res).toEqual(updated);

    client.query.mockResolvedValueOnce({ rows: [] });
    await expect(
      repo.updateEventStatus(client, 'evt-1', 1, { status: 'RESOLVED' }),
    ).rejects.toThrow(EventVersionConflictError);
  });

  it('createStatusHistory inserts audit record with defaults', async () => {
    client.query.mockResolvedValueOnce({ rows: [] });
    await repo.createStatusHistory(client, {
      eventId: 'evt-1',
      fromStatus: 'NOTIFIED',
      toStatus: 'ESCALATED',
      actorType: 'SCHEDULER',
    });
    expect(client.query).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO event_status_history'),
      ['evt-1', 'NOTIFIED', 'ESCALATED', null, 'SCHEDULER', null, null, '{}'],
    );
  });

  it('createConfirmation fetches user full_name when userId is present and skips when absent', async () => {
    client.query
      .mockResolvedValueOnce({
        rows: [
          {
            id: 'cf-1',
            event_id: 'evt-1',
            user_id: 'user-1',
            emergency_contact_id: null,
            channel: 'DASHBOARD',
            response: 'IM_OK',
            phase: 'INITIAL',
            is_authoritative: true,
            note: 'Safe',
            responded_at: new Date(),
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [{ full_name: 'Nguyen Van A' }] });
    const withUser = await repo.createConfirmation(client, {
      eventId: 'evt-1',
      userId: 'user-1',
      channel: 'DASHBOARD',
      response: 'IM_OK',
      phase: 'INITIAL',
      isAuthoritative: true,
      note: 'Safe',
    });
    expect(withUser.confirmed_by_name).toBe('Nguyen Van A');

    client.query.mockResolvedValueOnce({
      rows: [
        {
          id: 'cf-2',
          event_id: 'evt-1',
          user_id: null,
          emergency_contact_id: 'ec-1',
          channel: 'CONNECT_CALL',
          response: 'IM_OK',
          phase: 'EMERGENCY',
          is_authoritative: true,
          note: null,
          responded_at: new Date(),
        },
      ],
    });
    const withoutUser = await repo.createConfirmation(client, {
      eventId: 'evt-1',
      emergencyContactId: 'ec-1',
      channel: 'CONNECT_CALL',
      response: 'IM_OK',
      phase: 'EMERGENCY',
      isAuthoritative: true,
    });
    expect(withoutUser.confirmed_by_name).toBeUndefined();
  });

  it('findAuthoritativeConfirmation and findTelegramReplay return record or null', async () => {
    client.query.mockResolvedValueOnce({ rows: [{ id: 'cf-1' }] });
    expect(await repo.findAuthoritativeConfirmation(client, 'evt-1', 'INITIAL')).toEqual({
      id: 'cf-1',
    });
    client.query.mockResolvedValueOnce({ rows: [] });
    expect(await repo.findAuthoritativeConfirmation(client, 'evt-1', 'EMERGENCY')).toBeNull();

    client.query.mockResolvedValueOnce({ rows: [{ id: 'cf-tg' }] });
    expect(await repo.findTelegramReplay(client, '999')).toEqual({ id: 'cf-tg' });
    client.query.mockResolvedValueOnce({ rows: [] });
    expect(await repo.findTelegramReplay(client, '1000')).toBeNull();
  });

  it('authorizeTelegramConfirmation returns true only when rowCount === 1', async () => {
    const source = {
      notificationId: 'n-1',
      telegramUserId: 'tg-1',
      chatId: '-100123',
      messageId: '42',
      ttlSeconds: 3600,
    };
    client.query.mockResolvedValueOnce({ rowCount: 1, rows: [{ id: 'n-1' }] });
    expect(await repo.authorizeTelegramConfirmation(client, 'evt-1', 'user-1', source)).toBe(true);

    client.query.mockResolvedValueOnce({ rowCount: 0, rows: [] });
    expect(await repo.authorizeTelegramConfirmation(client, 'evt-1', 'user-1', source)).toBe(false);
  });

  it('createNotificationIntents delegates to personal intents when applicable and falls back to createNotificationIntent', async () => {
    notificationCloud.enqueuePersonalIntents.mockResolvedValueOnce(true);
    await repo.createNotificationIntents(client, {
      eventId: 'evt-1',
      channel: 'SNS_EMAIL',
      status: 'PENDING',
      escalationLevel: 1,
    });
    expect(client.query).not.toHaveBeenCalled();

    notificationCloud.enqueuePersonalIntents.mockResolvedValueOnce(false);
    client.query.mockResolvedValueOnce({ rows: [{ id: 'notif-call' }] });
    await repo.createNotificationIntents(client, {
      eventId: 'evt-1',
      channel: 'CONNECT_CALL',
      status: 'PENDING',
      escalationLevel: 2,
    });
    expect(notificationCloud.enqueueIntent).toHaveBeenCalledWith(client, 'notif-call', true);
  });

  it('findDueEventsForEscalation returns ordered due events', async () => {
    const due = [makeEvent()];
    client.query.mockResolvedValueOnce({ rows: due });
    expect(await repo.findDueEventsForEscalation(client, 10)).toEqual(due);
  });

  it('updateEventStatus passes bumpDeadlineVersion boolean flag', async () => {
    const updated = makeEvent({ version: 3, deadline_version: 2 });
    client.query.mockResolvedValueOnce({ rows: [updated] });
    const res = await repo.updateEventStatus(client, 'evt-1', 2, {
      status: 'NOTIFIED',
      bumpDeadlineVersion: true,
    });
    expect(res.deadline_version).toBe(2);
    expect(client.query).toHaveBeenCalledWith(
      expect.stringContaining('deadline_version = CASE WHEN $12::boolean'),
      expect.arrayContaining([true]),
    );
  });
});
