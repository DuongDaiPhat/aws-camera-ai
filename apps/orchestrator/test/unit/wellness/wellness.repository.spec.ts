import type { Pool, PoolClient } from 'pg';
import { WellnessRepository } from '../../../src/wellness/wellness.repository';
import type { WellnessObservationDto } from '../../../src/wellness/dto';

function makeScheduleRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'sch-1',
    owner_user_id: 'owner-1',
    resident_user_id: 'res-1',
    name: 'Morning Check',
    check_at: '08:00:00',
    days_of_week: [1, 2, 3, 4, 5],
    lookback_hours: 12,
    grace_seconds: 300,
    camera_ids: ['cam-1'],
    timezone: 'Asia/Ho_Chi_Minh',
    is_enabled: true,
    version: 1,
    activation_started_at: '2026-12-01T00:00:00.000Z',
    last_materialized_at: '2026-12-05T00:00:00.000Z',
    last_checked_at: '2026-12-05T01:00:00.000Z',
    deleted_at: null,
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeRunRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'run-1',
    schedule_id: 'sch-1',
    owner_user_id: 'owner-1',
    resident_user_id: 'res-1',
    local_date: new Date('2026-12-06T00:00:00.000Z'),
    scheduled_for: '2026-12-06T01:00:00.000Z',
    schedule_version: 1,
    schedule_snapshot: { name: 'Morning Check' },
    lookback_started_at: '2026-12-05T13:00:00.000Z',
    lookback_ended_at: '2026-12-06T01:00:00.000Z',
    last_activity_at: null,
    presence_state: 'HOME',
    presence_observation_id: 'obs-1',
    grace_seconds: 300,
    status: 'PENDING',
    decision_reason: null,
    evaluated_at: null,
    event_id: 'evt-1',
    request_sent_at: null,
    confirmation_deadline_at: null,
    delivery_deadline_at: null,
    attempt_count: 1,
    available_at: '2026-12-06T01:00:00.000Z',
    leased_until: null,
    lease_token: 'lt-1',
    last_error: null,
    created_at: '2026-12-06T01:00:00.000Z',
    updated_at: '2026-12-06T01:00:00.000Z',
    event_status: 'NOTIFIED',
    ...overrides,
  };
}

describe('WellnessRepository', () => {
  const client = {
    query: jest.fn(),
    release: jest.fn(),
  } as unknown as PoolClient & { query: jest.Mock; release: jest.Mock };
  const pool = {
    query: jest.fn(),
    connect: jest.fn().mockResolvedValue(client),
  } as unknown as Pool & { query: jest.Mock; connect: jest.Mock };
  const repo = new WellnessRepository(pool);

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('transaction commits on success and rolls back on error while always releasing client', async () => {
    client.query.mockResolvedValue({ rows: [] });
    const ok = await repo.transaction(async () => 'done');
    expect(ok).toBe('done');
    expect(client.query).toHaveBeenCalledWith('BEGIN');
    expect(client.query).toHaveBeenCalledWith('COMMIT');
    expect(client.release).toHaveBeenCalledTimes(1);

    await expect(
      repo.transaction(async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(client.query).toHaveBeenCalledWith('ROLLBACK');
    expect(client.release).toHaveBeenCalledTimes(2);
  });

  it('covers helper queries: databaseNow, isWellnessModuleEnabled, enabledCameraIds, timezoneExists, residentCanReceive, canAccessHousehold, getPoolClient', async () => {
    const now = new Date();
    pool.query.mockResolvedValueOnce({ rows: [{ now }] });
    expect(await repo.databaseNow()).toEqual(now);

    pool.query.mockResolvedValueOnce({ rows: [{ enabled: false }] });
    expect(await repo.isWellnessModuleEnabled('u1')).toBe(false);
    pool.query.mockResolvedValueOnce({ rows: [] });
    expect(await repo.isWellnessModuleEnabled('u1')).toBe(true);

    pool.query.mockResolvedValueOnce({ rows: [{ id: 'c1' }, { id: 'c2' }] });
    expect(await repo.enabledCameraIds('u1', ['c1'])).toEqual(['c1', 'c2']);

    pool.query.mockResolvedValueOnce({ rows: [{}] });
    expect(await repo.timezoneExists('Asia/Ho_Chi_Minh')).toBe(true);

    pool.query.mockResolvedValueOnce({ rows: [{}] });
    expect(await repo.residentCanReceive('res-1')).toBe(true);

    pool.query.mockResolvedValueOnce({ rows: [{ allowed: true }] });
    expect(await repo.canAccessHousehold('u1', 'o1')).toBe(true);

    expect(await repo.getPoolClient()).toBe(client);
  });

  it('covers verifyObservationSource, enqueueEventUpdate, and escalateWellness', async () => {
    client.query.mockResolvedValueOnce({ rows: [{ evidence: { ok: true } }] });
    const ev = await repo.verifyObservationSource(
      {
        observationId: 'o1',
        ownerUserId: 'ow1',
        residentUserId: 'r1',
        knownFaceId: 'kf1',
        identityEventId: 'ie1',
        cameraId: 'c1',
        sourceSessionId: 's1',
        trackId: 't1',
        kind: 'MOTION',
        observedAt: '2026-12-06T00:00:00.000Z',
      } as WellnessObservationDto,
      client,
    );
    expect(ev).toEqual({ ok: true });

    // escalateWellness when not updated returns early
    client.query.mockResolvedValueOnce({ rowCount: 0, rows: [] });
    await repo.escalateWellness('evt-1', 'owner-1', 'TIMEOUT', client);

    // escalateWellness when updated inserts history, telegram, connect_call, and outbox
    client.query
      .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: 'evt-1' }] })
      .mockResolvedValue({});
    await repo.escalateWellness('evt-1', 'owner-1', 'TIMEOUT', client);
    expect(client.query).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO event_status_history'),
      ['evt-1', 'TIMEOUT'],
    );
  });

  it('covers schedule CRUD: listSchedules (ADMIN/CAREGIVER/VIEWER), getScheduleById, findConflictingSchedule, createSchedule, updateSchedule, deleteSchedule, verifyResidentHouseholdLink', async () => {
    const row = makeScheduleRow();
    pool.query.mockResolvedValueOnce({ rows: [row] });
    expect(await repo.listSchedules('admin-1', 'ADMIN', 'res-1')).toHaveLength(1);
    pool.query.mockResolvedValueOnce({ rows: [row] });
    expect(await repo.listSchedules('cg-1', 'CAREGIVER', 'res-1')).toHaveLength(1);
    pool.query.mockResolvedValueOnce({ rows: [row] });
    expect(await repo.listSchedules('res-1', 'VIEWER')).toHaveLength(1);

    pool.query.mockResolvedValueOnce({ rows: [row] });
    expect((await repo.getScheduleById('sch-1'))?.id).toBe('sch-1');
    pool.query.mockResolvedValueOnce({ rows: [] });
    expect(await repo.getScheduleById('missing')).toBeNull();

    pool.query.mockResolvedValueOnce({ rows: [row] });
    expect((await repo.findConflictingSchedule('res-1', '08:00', 'sch-2'))?.id).toBe('sch-1');
    pool.query.mockResolvedValueOnce({ rows: [] });
    expect(await repo.findConflictingSchedule('res-1', '09:00')).toBeNull();

    pool.query.mockResolvedValueOnce({ rows: [row] });
    expect(
      (
        await repo.createSchedule({
          ownerUserId: 'owner-1',
          residentUserId: 'res-1',
          name: 'Morning Check',
          checkAt: '08:00',
          daysOfWeek: [1, 2, 3],
          lookbackHours: 12,
          graceSeconds: 300,
          cameraIds: [],
          timezone: 'Asia/Ho_Chi_Minh',
          isEnabled: true,
        })
      ).id,
    ).toBe('sch-1');

    pool.query.mockResolvedValueOnce({ rows: [row] });
    expect(
      (
        await repo.updateSchedule('sch-1', {
          residentUserId: 'res-1',
          name: 'Updated',
          checkAt: '09:00',
          daysOfWeek: [1],
          lookbackHours: 6,
          graceSeconds: 600,
          cameraIds: ['cam-1'],
          timezone: 'UTC',
          isEnabled: true,
        })
      )?.id,
    ).toBe('sch-1');
    pool.query.mockResolvedValueOnce({ rows: [] });
    expect(await repo.updateSchedule('missing', { isEnabled: false })).toBeNull();

    pool.query.mockResolvedValueOnce({ rows: [{ id: 'sch-1' }] });
    expect(await repo.deleteSchedule('sch-1')).toBe(true);

    pool.query.mockResolvedValueOnce({ rows: [{}] });
    expect(await repo.verifyResidentHouseholdLink('owner-1', 'res-1')).toBe(true);
  });

  it('covers observations & presence: findObservationById, saveObservation, getPresenceState, updatePresence, findActivityInWindow, hasActiveUnresolvedWellnessEvent', async () => {
    pool.query.mockResolvedValueOnce({ rows: [{ observation_id: 'o1' }] });
    expect((await repo.findObservationById('o1'))?.observation_id).toBe('o1');
    pool.query.mockResolvedValueOnce({ rows: [] });
    expect(await repo.findObservationById('missing')).toBeNull();

    pool.query.mockResolvedValueOnce({});
    await repo.saveObservation({
      observation_id: 'o1',
      owner_user_id: 'ow1',
      resident_user_id: 'r1',
      known_face_id: 'kf1',
      camera_id: 'c1',
      identity_event_id: 'ie1',
      source_session_id: 's1',
      track_id: 't1',
      kind: 'MOTION',
      observed_at: new Date(),
      received_at: new Date(),
      payload_hash: 'h',
      evidence: {},
    });

    const asOf = new Date('2026-12-06T10:00:00.000Z');
    pool.query.mockResolvedValueOnce({ rows: [] });
    expect(await repo.getPresenceState('ow1', 'r1', asOf)).toBe('UNKNOWN');

    pool.query.mockResolvedValueOnce({
      rows: [
        {
          state: 'HOME',
          observed_at: '2026-12-06T09:00:00.000Z',
          valid_until: '2026-12-06T12:00:00.000Z',
        },
      ],
    });
    expect(await repo.getPresenceState('ow1', 'r1', asOf)).toBe('HOME');

    pool.query.mockResolvedValueOnce({
      rows: [
        {
          state: 'HOME',
          observed_at: '2026-12-06T08:00:00.000Z',
          valid_until: '2026-12-06T09:00:00.000Z', // expired before asOf
        },
      ],
    });
    expect(await repo.getPresenceState('ow1', 'r1', asOf)).toBe('UNKNOWN');

    pool.query.mockResolvedValueOnce({ rowCount: 1 });
    expect(
      await repo.updatePresence({
        owner_user_id: 'ow1',
        resident_user_id: 'r1',
        state: 'HOME',
        observation_id: 'o1',
        observed_at: asOf,
        valid_until: new Date(asOf.getTime() + 3600_000),
        updated_at: asOf,
      }),
    ).toBe(true);

    pool.query.mockResolvedValueOnce({ rows: [{ observed_at: asOf.toISOString() }] });
    expect(await repo.findActivityInWindow('ow1', 'r1', ['c1'], asOf, asOf)).toEqual(asOf);
    pool.query.mockResolvedValueOnce({ rows: [] });
    expect(await repo.findActivityInWindow('ow1', 'r1', [], asOf, asOf)).toBeNull();

    pool.query.mockResolvedValueOnce({ rows: [{ id: 'evt-active' }] });
    expect(await repo.hasActiveUnresolvedWellnessEvent('ow1', 'r1')).toBe('evt-active');
    pool.query.mockResolvedValueOnce({ rows: [] });
    expect(await repo.hasActiveUnresolvedWellnessEvent('ow1', 'r1')).toBeNull();
  });

  it('covers runs/checks lifecycle: listChecks, getCheckById, getCheckByEventId, claimPendingRuns, reclaimExpiredLeases, updateRunDecision, recordDeliverySuccess, findDueDeliveryTimeouts, retryRun', async () => {
    const runRow = makeRunRow();
    pool.query
      .mockResolvedValueOnce({ rows: [{ total: 1 }] })
      .mockResolvedValueOnce({ rows: [runRow] });
    const list = await repo.listChecks('cg-1', 'CAREGIVER', {
      residentUserId: 'res-1',
      scheduleId: 'sch-1',
      page: 1,
      pageSize: 20,
    });
    expect(list.total).toBe(1);
    expect(list.data[0].local_date).toBe('2026-12-06');

    pool.query.mockResolvedValueOnce({ rows: [{ total: 0 }] }).mockResolvedValueOnce({ rows: [] });
    expect((await repo.listChecks('res-1', 'VIEWER', { page: 1, pageSize: 10 })).total).toBe(0);

    pool.query.mockResolvedValueOnce({ rows: [runRow] });
    expect((await repo.getCheckById('run-1'))?.id).toBe('run-1');
    pool.query.mockResolvedValueOnce({ rows: [] });
    expect(await repo.getCheckById('missing')).toBeNull();

    pool.query.mockResolvedValueOnce({ rows: [runRow] });
    expect((await repo.getCheckByEventId('evt-1'))?.id).toBe('run-1');
    pool.query.mockResolvedValueOnce({ rows: [] });
    expect(await repo.getCheckByEventId('missing')).toBeNull();

    client.query.mockResolvedValueOnce({ rows: [runRow] });
    expect(await repo.claimPendingRuns(5, 60, client)).toHaveLength(1);

    pool.query.mockResolvedValueOnce({ rows: [{ id: 'run-1' }] });
    expect(await repo.reclaimExpiredLeases()).toBe(1);

    client.query.mockResolvedValueOnce({ rowCount: 1 });
    await repo.updateRunDecision(
      'run-1',
      'lt-1',
      'ALERT_CREATED',
      {
        decisionReason: 'NO_ACTIVITY',
        eventId: 'evt-1',
        lastActivityAt: new Date(),
        presenceState: 'HOME',
        deliveryDeadlineAt: new Date(),
        evaluatedAt: new Date(),
      },
      client,
    );

    client.query.mockResolvedValueOnce({ rowCount: 0 });
    await expect(
      repo.updateRunDecision(
        'run-1',
        'bad-lease',
        'SKIPPED_AWAY',
        { evaluatedAt: new Date() },
        client,
      ),
    ).rejects.toThrow('Wellness run lease no longer belongs');

    client.query.mockResolvedValueOnce({ rows: [{ id: 'run-1' }] });
    expect(await repo.recordDeliverySuccess('evt-1', new Date(), 300, client)).toBe(true);

    client.query.mockResolvedValueOnce({ rows: [runRow] });
    expect(await repo.findDueDeliveryTimeouts(10, client)).toHaveLength(1);

    pool.query.mockResolvedValueOnce({});
    await repo.updateScheduleLastCheckedAt('sch-1', new Date());
    pool.query.mockResolvedValueOnce({});
    await repo.retryRun('run-1', 'lt-1', 'transient error');
  });

  it('covers materializeOccurrences and processWellnessTimeouts', async () => {
    const sch = makeScheduleRow();
    const now = new Date('2026-12-06T08:05:00.000Z');
    // getActiveEnabledSchedules
    pool.query.mockResolvedValueOnce({ rows: [sch] });
    // inside transaction: lock -> getScheduleById -> isWellnessModuleEnabled -> verifyResidentHouseholdLink -> residentCanReceive -> databaseNow -> enabledCameraIds -> due -> insertCheckRunIfNotExists -> update last_materialized_at
    client.query
      .mockResolvedValueOnce({}) // BEGIN
      .mockResolvedValueOnce({ rows: [{ id: 'sch-1' }] }) // FOR UPDATE
      .mockResolvedValueOnce({ rows: [sch] }) // getScheduleById
      .mockResolvedValueOnce({ rows: [{ enabled: true }] }) // isWellnessModuleEnabled
      .mockResolvedValueOnce({ rows: [{}] }) // verifyResidentHouseholdLink
      .mockResolvedValueOnce({ rows: [{}] }) // residentCanReceive
      .mockResolvedValueOnce({ rows: [{ now }] }) // databaseNow
      .mockResolvedValueOnce({ rows: [{ id: 'cam-1' }] }) // enabledCameraIds
      .mockResolvedValueOnce({
        rows: [{ local_date: '2026-12-06', scheduled_for: new Date('2026-12-06T08:00:00.000Z') }],
      }) // due
      .mockResolvedValueOnce({ rows: [{ id: 'run-new' }] }) // insertCheckRunIfNotExists
      .mockResolvedValueOnce({}) // update last_materialized_at
      .mockResolvedValueOnce({}); // COMMIT
    expect(await repo.materializeOccurrences(3600, 10)).toBe(1);

    // processWellnessTimeouts: 1 confirmation timeout + 1 delivery timeout
    const past = new Date('2026-12-06T07:00:00.000Z');
    client.query
      .mockResolvedValueOnce({}) // BEGIN
      .mockResolvedValueOnce({
        rows: [
          { id: 'evt-to', wellness_owner_user_id: 'owner-1' },
          { id: 'evt-del', wellness_owner_user_id: 'owner-1' },
        ],
      })
      .mockResolvedValueOnce({
        rows: [{ request_sent_at: past, confirmation_deadline_at: past }],
      })
      .mockResolvedValueOnce({ rows: [{ now }] })
      .mockResolvedValueOnce({ rowCount: 0, rows: [] }) // escalateWellness evt-to
      .mockResolvedValueOnce({
        rows: [{ request_sent_at: null, delivery_deadline_at: past }],
      })
      .mockResolvedValueOnce({ rows: [{ now }] })
      .mockResolvedValueOnce({ rowCount: 0, rows: [] }) // escalateWellness evt-del
      .mockResolvedValueOnce({}); // COMMIT
    await repo.processWellnessTimeouts(10);
  });
});
