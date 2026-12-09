import { ConfigService } from '@nestjs/config';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  canonicalJson,
  checkResponse,
  scheduleResponse,
  wellnessInteger,
} from '../../../src/wellness/wellness-policy';
import type {
  WellnessCheckRunRecord,
  WellnessScheduleRecord,
} from '../../../src/wellness/wellness.types';
import {
  CreateWellnessScheduleDto,
  UpdateWellnessScheduleDto,
  WellnessObservationDto,
} from '../../../src/wellness/dto';
import { EventsService } from '../../../src/events/events.service';
import { EventsRepository } from '../../../src/events/events.repository';
import { MediaService } from '../../../src/media/media.service';
import { EscalationEngineService } from '../../../src/escalation/escalation-engine.service';
import type { TokenService, TokenClaims } from '../../../src/auth/auth.types';
import type { IStorageService } from '../../../src/storage/storage.interface';
import type { EventSummaryDto } from '../../../src/events/dto/event-summary-response.dto';
import { TelegramAdapter } from '../../../src/notifications/telegram/telegram.adapter';
import { WellnessSchedulerService } from '../../../src/wellness/wellness-scheduler.service';
import { WellnessRepository } from '../../../src/wellness/wellness.repository';

describe('US20 policy regression', () => {
  it('flag off drains existing deadlines without materializing, reclaiming or claiming new work', async () => {
    const repository = {
      processWellnessTimeouts: jest.fn(),
      materializeOccurrences: jest.fn(),
      reclaimExpiredLeases: jest.fn(),
      claimPendingRuns: jest.fn(),
    };
    const scheduler = new WellnessSchedulerService(
      repository as unknown as WellnessRepository,
      new ConfigService({ M5_ENABLED: 'false' }),
    );
    await scheduler.tick();
    expect(repository.processWellnessTimeouts).toHaveBeenCalledWith(50);
    expect(repository.materializeOccurrences).not.toHaveBeenCalled();
    expect(repository.reclaimExpiredLeases).not.toHaveBeenCalled();
    expect(repository.claimPendingRuns).not.toHaveBeenCalled();
  });
  it('canonicalizes nested object keys but preserves meaningful array order', () => {
    expect(canonicalJson({ b: { y: 2, x: 1 }, a: [1, 2] })).toBe(
      canonicalJson({ a: [1, 2], b: { x: 1, y: 2 } }),
    );
    expect(canonicalJson({ a: [1, 2] })).not.toBe(canonicalJson({ a: [2, 1] }));
  });
  it.each(['0', '-1', '1.5', 'Infinity', 'text', '86401'])(
    'rejects invalid runtime limit %s',
    (value) => {
      expect(() => wellnessInteger(new ConfigService({ SETTING: value }), 'SETTING', 30)).toThrow();
    },
  );
  it.each([
    { lookbackHours: 0 },
    { lookbackHours: 25 },
    { graceSeconds: 59 },
    { graceSeconds: 3601 },
    { daysOfWeek: [] },
    { daysOfWeek: [1, 1] },
    { daysOfWeek: [0, 8] },
    { cameraIds: ['not-uuid'] },
    { checkAt: '25:00' },
  ])('rejects schedule contract violation %j', async (input) => {
    expect(
      await validate(
        plainToInstance(CreateWellnessScheduleDto, {
          residentUserId: '22222222-2222-4222-8222-222222222222',
          checkAt: '09:00',
          ...input,
        }),
      ),
    ).not.toHaveLength(0);
  });
  it('requires provenance on internal observations; partial updates keep validation', async () => {
    expect(
      (
        await validate(
          plainToInstance(WellnessObservationDto, {
            observationId: '33333333-3333-4333-8333-333333333333',
            ownerUserId: '11111111-1111-4111-8111-111111111111',
            residentUserId: '22222222-2222-4222-8222-222222222222',
            sourceSessionId: 'qa',
            trackId: 'qa',
            kind: 'MOTION',
            observedAt: '2026-10-18T00:00:00Z',
          }),
        )
      ).map((e) => e.property),
    ).toEqual(expect.arrayContaining(['cameraId', 'identityEventId', 'knownFaceId']));
    expect(
      await validate(plainToInstance(UpdateWellnessScheduleDto, { daysOfWeek: [] })),
    ).not.toHaveLength(0);
  });
  it('M5 SSE reaches owner, resident and admin; camera events reach their owner and admin', async () => {
    const tokens = {
      verifyAccessToken: (token: string) =>
        ({ sub: token, role: token === 'admin' ? 'ADMIN' : 'VIEWER' }) as TokenClaims,
    } as TokenService;
    const events = new EventsService(
      {
        canReceiveEvent: async (id: string, recipients: string[]) =>
          id === 'admin' || recipients.includes(id),
      } as unknown as EventsRepository,
      {} as MediaService,
      {} as EscalationEngineService,
      {} as IStorageService,
      tokens,
    );
    const received: Record<string, string[]> = { owner: [], resident: [], other: [], admin: [] };
    const subscriptions = await Promise.all(
      Object.keys(received).map(async (id) =>
        (await events.streamEvents(id)).subscribe((message) =>
          received[id].push(String(message.data)),
        ),
      ),
    );
    events.emitEvent(
      { id: 'wellness', eventType: 'WELLNESS_TIMEOUT' } as EventSummaryDto,
      'event.updated',
      ['owner', 'resident'],
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(received.other).toHaveLength(0);
    expect(received.owner).toHaveLength(1);
    expect(received.resident).toHaveLength(1);
    expect(received.admin).toHaveLength(1);
    events.emitEvent(
      { id: 'camera-event', eventType: 'PERSON_DETECTED' } as EventSummaryDto,
      'event.created',
      ['owner'],
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(received.other).toHaveLength(0);
    expect(received.resident).toHaveLength(1);
    expect(received.owner).toHaveLength(2);
    expect(received.admin).toHaveLength(2);
    subscriptions.forEach((s) => s.unsubscribe());
  });
  it('never sends a Telegram token to a configurable remote endpoint', () => {
    expect(
      () =>
        new TelegramAdapter(new ConfigService({ TELEGRAM_API_BASE_URL: 'https://example.org' })),
    ).toThrow();
    expect(
      () =>
        new TelegramAdapter(new ConfigService({ TELEGRAM_API_BASE_URL: 'http://127.0.0.1:55435' })),
    ).not.toThrow();
  });

  it('uses fallback for missing wellnessInteger keys and maps schedule/check nullable responses', () => {
    expect(wellnessInteger(new ConfigService({}), 'MISSING_KEY', 45)).toBe(45);
    expect(wellnessInteger(new ConfigService({ BOUND: 10 }), 'BOUND', 5, 10)).toBe(10);
    expect(canonicalJson(null)).toBe('null');

    const scheduleReady: WellnessScheduleRecord = {
      id: 'sched-1',
      owner_user_id: 'owner-1',
      resident_user_id: 'res-1',
      name: 'Morning',
      check_at: '09:00:00',
      days_of_week: [1, 3, 5],
      lookback_hours: 6,
      grace_seconds: 300,
      camera_ids: ['cam-1'],
      timezone: 'Asia/Ho_Chi_Minh',
      is_enabled: true,
      version: 2,
      activation_started_at: new Date('2026-10-14T00:00:00Z'),
      last_materialized_at: null,
      last_checked_at: null,
      deleted_at: null,
      created_at: new Date('2026-10-14T00:00:00Z'),
      updated_at: new Date('2026-10-14T00:00:00Z'),
    };
    expect(scheduleResponse(scheduleReady)).toMatchObject({
      ownerUserId: 'owner-1',
      checkAt: '09:00',
      configurationStatus: 'READY',
    });

    expect(
      scheduleResponse({
        ...scheduleReady,
        owner_user_id: null as unknown as string,
      }),
    ).toMatchObject({
      ownerUserId: undefined,
      configurationStatus: 'INVALID_CONFIG',
    });

    const baseCheck: WellnessCheckRunRecord = {
      id: 'chk-1',
      schedule_id: 'sched-1',
      owner_user_id: 'owner-1',
      resident_user_id: 'res-1',
      local_date: '2026-10-14T00:00:00Z',
      scheduled_for: new Date('2026-10-14T02:00:00Z'),
      schedule_version: 1,
      schedule_snapshot: {},
      lookback_started_at: new Date('2026-10-13T20:00:00Z'),
      lookback_ended_at: new Date('2026-10-14T02:00:00Z'),
      last_activity_at: null,
      presence_state: 'HOME',
      presence_observation_id: null,
      status: 'PENDING',
      decision_reason: null,
      grace_seconds: 300,
      event_id: null,
      event_status: null,
      evaluated_at: null,
      request_sent_at: null,
      confirmation_deadline_at: null,
      delivery_deadline_at: null,
      attempt_count: 0,
      available_at: new Date('2026-10-14T02:00:00Z'),
      leased_until: null,
      lease_token: null,
      last_error: null,
      created_at: new Date('2026-10-14T02:00:00Z'),
      updated_at: new Date('2026-10-14T02:00:00Z'),
    };

    expect(checkResponse(baseCheck)).toMatchObject({
      localDate: '2026-10-14',
      lastActivityAt: null,
      eventStatus: null,
      evaluatedAt: null,
      requestSentAt: null,
      confirmationDeadlineAt: null,
      deliveryDeadlineAt: null,
    });

    const ts = new Date('2026-10-14T02:05:00Z');
    expect(
      checkResponse({
        ...baseCheck,
        last_activity_at: ts,
        event_id: 'evt-1',
        event_status: 'NOTIFIED',
        evaluated_at: ts,
        request_sent_at: ts,
        confirmation_deadline_at: ts,
        delivery_deadline_at: ts,
      }),
    ).toMatchObject({
      lastActivityAt: ts.toISOString(),
      eventStatus: 'NOTIFIED',
      evaluatedAt: ts.toISOString(),
      requestSentAt: ts.toISOString(),
      confirmationDeadlineAt: ts.toISOString(),
      deliveryDeadlineAt: ts.toISOString(),
    });
  });
});
