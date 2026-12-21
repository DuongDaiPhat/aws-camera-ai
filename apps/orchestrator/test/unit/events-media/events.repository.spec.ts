import { EventsRepository } from '../../../src/events/events.repository';
import type { Pool } from 'pg';

describe('EventsRepository (US-03, US-06)', () => {
  let repository: EventsRepository;
  let mockPool: { query: jest.Mock };

  beforeEach(() => {
    mockPool = {
      query: jest.fn(),
    };
    repository = new EventsRepository(mockPool as unknown as Pool);
  });

  it('returns notification status scoped to the same camera visibility as event details', async () => {
    const data = [
      { id: 'note-1', channel: 'SNS_EMAIL', status: 'PENDING', errorCode: 'UNCERTAIN' },
    ];
    mockPool.query.mockResolvedValueOnce({ rows: [{ data }] });
    await expect(repository.listEventNotifications('event-1', 'actor-1')).resolves.toEqual({
      data,
    });
    const [query, args] = mockPool.query.mock.calls[0]!;
    expect(query).toContain('n.event_id = e.id');
    expect(query).toContain('can_access_camera($2, camera.id)');
    expect(query).toContain('shares_camera_household($2, e.wellness_owner_user_id)');
    expect(query).not.toContain('error_message');
    expect(query).toContain('LEFT JOIN users recipient ON recipient.id=n.recipient_user_id');
    expect(query).toContain('recipient.full_name');
    expect(query).not.toContain("'recipient_user_id'");
    expect(query).not.toContain("'recipientUserId'");
    expect(args).toEqual(['event-1', 'actor-1']);
  });

  it('returns null when the event is absent or inaccessible', async () => {
    mockPool.query.mockResolvedValueOnce({ rows: [] });
    await expect(repository.listEventNotifications('event-1', null)).resolves.toBeNull();
  });

  describe('findCameraBySlug', () => {
    it('tra ve camera neu tim thay', async () => {
      const mockCam = { id: 'cam-1', name: 'Camera 1', slug: 'camera_1' };
      mockPool.query.mockResolvedValueOnce({ rows: [mockCam] });

      const res = await repository.findCameraBySlug('camera_1');
      expect(res).toEqual(mockCam);
      expect(mockPool.query).toHaveBeenCalledWith(expect.stringContaining('WHERE c.slug = $1'), [
        'camera_1',
      ]);
    });

    it('tra ve null neu khong tim thay', async () => {
      mockPool.query.mockResolvedValueOnce({ rows: [] });
      const res = await repository.findCameraBySlug('not_found');
      expect(res).toBeNull();
    });
  });

  describe('findZoneByCameraAndSlug', () => {
    it('tra ve zone neu tim thay', async () => {
      const mockZone = { id: 'z-1', camera_id: 'c-1', name: 'Zone 1', slug: 'zone_1' };
      mockPool.query.mockResolvedValueOnce({ rows: [mockZone] });

      const res = await repository.findZoneByCameraAndSlug('c-1', 'zone_1');
      expect(res).toEqual(mockZone);
    });

    it('tra ve null neu khong tim thay', async () => {
      mockPool.query.mockResolvedValueOnce({ rows: [] });
      const res = await repository.findZoneByCameraAndSlug('c-1', 'z-none');
      expect(res).toBeNull();
    });
  });

  describe('createEvent', () => {
    const input = {
      cameraId: 'c-1',
      zoneId: 'z-1',
      eventType: 'FALL_DETECTED' as const,
      source: 'FRIGATE',
      trackId: 'track-1',
      dedupKey: 'dedup-1',
      detectionConfidence: 0.9,
      detectedAt: new Date(),
    };

    it('ghi thanh cong su kien moi', async () => {
      const createdRecord = { id: 'evt-1', ...input };
      mockPool.query.mockResolvedValueOnce({ rows: [createdRecord] });

      const res = await repository.createEvent(input);
      expect(res).toEqual(createdRecord);
    });

    it('tra ve null khi bi trung lap (conflict)', async () => {
      mockPool.query.mockResolvedValueOnce({ rows: [] });
      const res = await repository.createEvent(input);
      expect(res).toBeNull();
    });

    it('nem loi khi query that bai', async () => {
      mockPool.query.mockRejectedValueOnce(new Error('DB Error'));
      await expect(repository.createEvent(input)).rejects.toThrow('DB Error');
    });
  });

  describe('listEvents', () => {
    it('uses notification age for the read-only inbox filter without altering raw event statuses', async () => {
      mockPool.query
        .mockResolvedValueOnce({ rows: [{ total: 0 }] })
        .mockResolvedValueOnce({ rows: [] });
      await repository.listEvents({ page: 1, pageSize: 10, notificationState: 'done' });
      const [sql, bounds] = mockPool.query.mock.calls[0]!;
      expect(sql).toContain("INTERVAL '3 hours'");
      expect(sql).toContain("INTERVAL '8 hours'");
      expect(sql).toContain("WHEN e.status = 'LOGGED_ONLY' THEN 'logged'");
      expect(bounds).toEqual(['done']);
      expect(mockPool.query.mock.calls[1]?.[0]).toContain('ORDER BY e.detected_at DESC, e.id DESC');
    });
    it('loc theo cac tieu chi day du va phan trang chinh xac', async () => {
      mockPool.query
        .mockResolvedValueOnce({ rows: [{ total: 10 }] }) // Count query
        .mockResolvedValueOnce({ rows: [{ id: 'evt-1' }, { id: 'evt-2' }] }); // Data query

      const result = await repository.listEvents({
        page: 2,
        pageSize: 5,
        eventType: ['FALL_DETECTED'],
        status: ['NOTIFIED'],
        priority: ['P0'],
        cameraId: 'cam-1',
        zoneId: 'z-1',
        from: '2026-09-01T00:00:00Z',
        to: '2026-09-19T23:59:59Z',
        isFalseAlarm: false,
      });

      expect(result.total).toBe(10);
      expect(result.events).toHaveLength(2);
      expect(mockPool.query).toHaveBeenCalledTimes(2);
    });

    it('sorts actionable P0 and P1 before applying the page limit when requested', async () => {
      mockPool.query
        .mockResolvedValueOnce({ rows: [{ total: 30 }] })
        .mockResolvedValueOnce({ rows: [] });
      await repository.listEvents({ page: 2, pageSize: 10, urgentFirst: true });
      const [sql, params] = mockPool.query.mock.calls[1]!;
      expect(sql).toMatch(/ORDER BY CASE[\s\S]*WHEN 'P0' THEN 0 WHEN 'P1' THEN 1[\s\S]*LIMIT/);
      expect(sql).toContain('e.escalation_deadline_at');
      expect(params).toEqual([10, 10]);
    });

    it('hoat dong mac dinh khi khong truyen filter', async () => {
      mockPool.query
        .mockResolvedValueOnce({ rows: [{ total: 0 }] })
        .mockResolvedValueOnce({ rows: [] });

      const result = await repository.listEvents({
        page: 1,
        pageSize: 20,
      });

      expect(result.total).toBe(0);
      expect(result.events).toHaveLength(0);
    });
  });

  describe('findEventDetailById', () => {
    it('lay du cot chi tiet cua su kien', async () => {
      const record = { id: 'evt-123', source: 'FRIGATE', ai_results: [] };
      mockPool.query.mockResolvedValueOnce({ rows: [record] });

      const res = await repository.findEventDetailById('evt-123');

      expect(res).toEqual(record);
      expect(mockPool.query).toHaveBeenCalledWith(expect.stringContaining('e.correlation_id'), [
        'evt-123',
      ]);
    });

    it('tra ve null khi khong tim thay', async () => {
      mockPool.query.mockResolvedValueOnce({ rows: [] });
      expect(await repository.findEventDetailById('none')).toBeNull();
    });
  });

  describe('listStatusHistoryByEventId', () => {
    it('gioi han so ban ghi lich su tra ve', async () => {
      mockPool.query.mockResolvedValueOnce({ rows: [] });

      await repository.listStatusHistoryByEventId('evt-1', 50);

      expect(mockPool.query).toHaveBeenCalledWith(expect.stringContaining('LIMIT $2'), [
        'evt-1',
        50,
      ]);
    });
  });

  describe('getEventStats', () => {
    it('gop ket qua cua nam truy van thanh mot ban ghi thong ke', async () => {
      const aggregate = {
        total_events: 5,
        person_detected_count: 4,
        pending_count: 2,
        resolved_count: 3,
        false_alarm_count: 0,
        latest_event_at: new Date('2026-09-19T10:00:00Z'),
      };
      const byType = [{ event_type: 'PERSON_DETECTED', count: 4 }];
      const byPriority = [{ priority: 'P3', count: 4 }];
      const cameras = { online_count: 2, total_count: 3 };
      const latestPending = {
        id: 'evt-1',
        event_type: 'PERSON_DETECTED',
        priority: 'P3',
        camera_name: 'Camera bep',
        zone_name: null,
        detected_at: new Date('2026-09-19T09:00:00Z'),
      };

      // getEventStats chay 5 truy van song song nen thu tu tra ve phai khop theo query
      mockPool.query.mockImplementation((sql: string) => {
        if (sql.includes('person_detected_count')) return Promise.resolve({ rows: [aggregate] });
        if (sql.includes('GROUP BY event_type')) return Promise.resolve({ rows: byType });
        if (sql.includes('GROUP BY priority')) return Promise.resolve({ rows: byPriority });
        if (sql.includes('FROM cameras c')) return Promise.resolve({ rows: [cameras] });
        return Promise.resolve({ rows: [latestPending] });
      });

      const stats = await repository.getEventStats(new Date('2026-09-18T10:00:00Z'), 20);

      expect(stats.aggregate).toEqual(aggregate);
      expect(stats.byType).toEqual(byType);
      expect(stats.byPriority).toEqual(byPriority);
      expect(stats.cameras).toEqual(cameras);
      expect(stats.latestPendingEvent).toEqual(latestPending);
    });

    it('tra ve gia tri 0 khi chua co du lieu nao', async () => {
      mockPool.query.mockResolvedValue({ rows: [] });

      const stats = await repository.getEventStats(new Date('2026-09-18T10:00:00Z'), 20);

      expect(stats.aggregate.total_events).toBe(0);
      expect(stats.cameras).toEqual({ online_count: 0, total_count: 0 });
      expect(stats.latestPendingEvent).toBeNull();
    });
  });

  describe('findEventSummaryById', () => {
    it('tra ve event record khi tim thay', async () => {
      const record = { id: 'evt-123' };
      mockPool.query.mockResolvedValueOnce({ rows: [record] });

      const res = await repository.findEventSummaryById('evt-123');
      expect(res).toEqual(record);
    });

    it('tra ve null khi khong tim thay', async () => {
      mockPool.query.mockResolvedValueOnce({ rows: [] });
      const res = await repository.findEventSummaryById('none');
      expect(res).toBeNull();
    });
  });

  describe('remaining visibility, zone, dedup, collection sync, and SOS branches', () => {
    it('checks canReceiveEvent, canViewEvent, findEligibleZones, findEventByDedupKey, updateEvent, and face collection version', async () => {
      mockPool.query
        .mockResolvedValueOnce({ rowCount: 1 }) // canReceiveEvent -> canViewEvent
        .mockResolvedValueOnce({ rowCount: 1 }) // canReceiveEvent via recipients
        .mockResolvedValueOnce({ rowCount: 0 }) // canViewEvent false
        .mockResolvedValueOnce({ rows: [{ id: 'z1' }] }) // findEligibleZones
        .mockResolvedValueOnce({ rows: [{ id: 'e1' }] }) // findEventByDedupKey
        .mockResolvedValueOnce({ rows: [] }) // findEventByDedupKey null
        .mockResolvedValueOnce({ rows: [{ id: 'e2' }] }) // updateEvent
        .mockResolvedValueOnce({ rows: [] }) // updateEvent null
        .mockResolvedValueOnce({ rows: [{ synced_version: 7 }] }) // synced version
        .mockResolvedValueOnce({ rows: [] }); // default version 1

      await expect(repository.canReceiveEvent('u1', ['r1'], 'evt-1')).resolves.toBe(true);
      await expect(repository.canReceiveEvent('u1', ['r1'])).resolves.toBe(true);
      await expect(repository.canViewEvent('u1', 'evt-2')).resolves.toBe(false);
      await expect(repository.findEligibleZones('cam-1', [])).resolves.toEqual([]);
      await expect(repository.findEligibleZones('cam-1', ['z1'])).resolves.toEqual([{ id: 'z1' }]);
      await expect(repository.findEventByDedupKey('dk-1')).resolves.toEqual({ id: 'e1' });
      await expect(repository.findEventByDedupKey('missing')).resolves.toBeNull();
      await expect(
        repository.updateEvent({
          eventId: 'e2',
          cameraId: 'cam-1',
          zoneId: null,
          eventType: 'PERSON_DETECTED',
          priority: 'P3',
          detectionConfidence: 0.85,
        }),
      ).resolves.toEqual({ id: 'e2' });
      await expect(
        repository.updateEvent({
          eventId: 'missing',
          cameraId: 'cam-1',
          zoneId: 'z1',
          zoneName: 'Zone',
          eventType: 'RESTRICTED_ZONE',
          priority: 'P1',
          detectionConfidence: 0.9,
        }),
      ).resolves.toBeNull();
      await expect(repository.getSyncedFaceCollectionVersion('owner-1')).resolves.toBe(7);
      await expect(repository.getSyncedFaceCollectionVersion('owner-2')).resolves.toBe(1);
    });

    it('creates SOS event with status history and notifications, and rolls back when actor is missing', async () => {
      const client = { query: jest.fn(), release: jest.fn() };
      (mockPool as unknown as { connect: jest.Mock }).connect = jest.fn().mockResolvedValue(client);

      client.query
        .mockResolvedValueOnce({}) // BEGIN
        .mockResolvedValueOnce({
          rows: [{ id: 'u1', full_name: 'Viewer One', household_owner_id: 'owner-1' }],
        })
        .mockResolvedValueOnce({ rows: [{ id: 'sos-evt-1' }] }) // INSERT events
        .mockResolvedValueOnce({}) // history
        .mockResolvedValueOnce({}) // notifications
        .mockResolvedValueOnce({}); // COMMIT

      await expect(repository.createSosEvent('u1', ' Help me ')).resolves.toBe('sos-evt-1');
      expect(client.release).toHaveBeenCalledTimes(1);

      client.query
        .mockResolvedValueOnce({}) // BEGIN
        .mockResolvedValueOnce({ rows: [] }) // user not found
        .mockResolvedValueOnce({}); // ROLLBACK

      await expect(repository.createSosEvent('missing-user')).rejects.toThrow(
        'Active user not found for SOS event',
      );
      expect(client.query).toHaveBeenLastCalledWith('ROLLBACK');
      expect(client.release).toHaveBeenCalledTimes(2);
    });

    it('throws ConflictException (409) when an active SOS/wellness event already exists (PG 23505)', async () => {
      const client = { query: jest.fn(), release: jest.fn() };
      (mockPool as unknown as { connect: jest.Mock }).connect = jest.fn().mockResolvedValue(client);

      const uniqueViolation = Object.assign(
        new Error('duplicate key value violates unique constraint'),
        { code: '23505', constraint: 'idx_events_one_active_wellness_resident' },
      );

      client.query
        .mockResolvedValueOnce({}) // BEGIN
        .mockResolvedValueOnce({
          rows: [{ id: 'u1', full_name: 'Viewer One', household_owner_id: 'owner-1' }],
        })
        .mockRejectedValueOnce(uniqueViolation) // INSERT events hits unique index
        .mockResolvedValueOnce({}); // ROLLBACK

      await expect(repository.createSosEvent('u1')).rejects.toMatchObject({
        status: 409,
        message: 'Bạn đã có một yêu cầu trợ giúp khẩn cấp đang chờ xử lý trong hộ.',
      });
      expect(client.query).toHaveBeenLastCalledWith('ROLLBACK');
      expect(client.release).toHaveBeenCalledTimes(1);
    });
  });
});
