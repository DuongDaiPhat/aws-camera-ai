import { ConfigService } from '@nestjs/config';
import type { DatabaseService } from '../../../src/database/database.service';
import type { PoolClient } from 'pg';
import { expandEvoiceIntent } from '../../../src/notification-cloud/evoice-fanout';
import { EvoiceResultsController } from '../../../src/notification-cloud/evoice-results.controller';
import {
  EvoiceResultsProvider,
  parseEvoiceStatus,
} from '../../../src/notification-cloud/evoice-results.provider';
import { EvoiceResultsService } from '../../../src/notification-cloud/evoice-results.service';
import { readEvoicePhones } from '../../../src/notification-cloud/notification-cloud.config';

const settings = {
  APP_ENV: 'staging',
  NOTIFICATION_VOICE_PROVIDER: 'evoice',
  EVOICE_API_KEY: 'fake',
  EVOICE_SECRET_KEY: 'fake',
  EVOICE_RESULT_POLL_SECONDS: '2',
};

describe('eVoice provider result verification', () => {
  it.each([
    ['ANSWERED', '1', 'ANSWERED_CONFIRMED'],
    ['ANSWERED', 1, 'ANSWERED_CONFIRMED'],
    ['ANSWERED', '2', 'ANSWERED_NO_INPUT'],
    ['ANSWERED', undefined, 'ANSWERED_NO_INPUT'],
    ['NOANSWERED', '1', 'NO_ANSWER_OR_FAILED'],
    ['PROCESSING', undefined, 'UNKNOWN'],
  ])('interprets %s with input %s', (callstatus, ivr, outcome) => {
    expect(parseEvoiceStatus({ CodeResponse: '100', callstatus, ivr, callduration: 20 })).toEqual({
      outcome,
      durationSeconds: 20,
    });
  });
  it('rejects invalid responses and ignores an invalid duration', () => {
    expect(() => parseEvoiceStatus(null)).toThrow();
    expect(() => parseEvoiceStatus({ CodeResponse: '101' })).toThrow();
    expect(parseEvoiceStatus({ CodeResponse: 100 })).toEqual({
      outcome: 'UNKNOWN',
      durationSeconds: null,
    });
  });
  it('looks up exactly the provider ID over HTTPS and refuses invalid account configuration', async () => {
    const original = jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({ CodeResponse: '100', callstatus: 'ANSWERED', ivr: '1' }),
    } as Response);
    try {
      const provider = new EvoiceResultsProvider(new ConfigService(settings));
      expect(await provider.lookup('call-one')).toMatchObject({ outcome: 'ANSWERED_CONFIRMED' });
      const url = new URL(original.mock.calls[0][0] as string);
      expect(url.origin).toBe('https://voiceapi.esms.vn');
      expect(url.searchParams.get('ReferenceId')).toBe('call-one');
      await expect(provider.lookup('invalid/id')).rejects.toThrow();
      original.mockResolvedValueOnce({ ok: false } as Response);
      await expect(provider.lookup('call-one')).rejects.toThrow();
      const missing = new EvoiceResultsProvider(new ConfigService({}));
      expect(missing.enabled).toBe(false);
      await expect(missing.lookup('call-one')).rejects.toThrow();
      expect(
        () => new EvoiceResultsProvider(new ConfigService({ EVOICE_HTTP_TIMEOUT_SECONDS: '9' })),
      ).toThrow();
    } finally {
      original.mockRestore();
    }
  });
});

describe('eVoice callbacks and result polling', () => {
  const call = { notification_id: 'notification-one', provider_id: 'call-one' };
  const fixture = (config: Record<string, string> = settings) => {
    const query = jest.fn().mockResolvedValue({ rows: [] });
    const transaction = jest.fn();
    const db = { query, transaction } as unknown as DatabaseService;
    const lookup = jest.fn();
    const provider = { enabled: true, lookup } as unknown as EvoiceResultsProvider;
    const service = new EvoiceResultsService(new ConfigService(config), db, provider);
    return { service, query, transaction, lookup };
  };
  it('does not start the polling loop outside Staging', async () => {
    const { service, query } = fixture({ ...settings, APP_ENV: 'production' });
    service.onModuleInit();
    await service.verifyDue();
    await service.onModuleDestroy();
    expect(query).not.toHaveBeenCalled();
    expect(() => fixture({ ...settings, EVOICE_RESULT_POLL_SECONDS: '0' })).toThrow();
  });

  it('requires result lookup credentials before enabling real calls', () => {
    const unavailable = { enabled: false } as EvoiceResultsProvider;
    const db = {} as DatabaseService;
    expect(
      () =>
        new EvoiceResultsService(
          new ConfigService({ ...settings, SENDER_DRY_RUN: 'false' }),
          db,
          unavailable,
        ),
    ).toThrow('require credentials');
    expect(
      () =>
        new EvoiceResultsService(
          new ConfigService({ ...settings, SENDER_DRY_RUN: 'true' }),
          db,
          unavailable,
        ),
    ).not.toThrow();
  });
  it('schedules polling and stops on destruction', async () => {
    jest.useFakeTimers();
    try {
      const { service, query } = fixture();
      service.onModuleInit();
      await jest.advanceTimersByTimeAsync(2000);
      expect(query).toHaveBeenCalledTimes(1);
      await service.onModuleDestroy();
      await jest.advanceTimersByTimeAsync(4000);
      expect(query).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });
  it('only handles a valid callback ID as a lookup hint', async () => {
    const { service, query, lookup } = fixture();
    const controller = new EvoiceResultsController(service);
    await controller.callback(undefined);
    await controller.callback('invalid/id');
    expect(query).not.toHaveBeenCalled();
    await controller.callback('call-one');
    expect(query.mock.calls[0][1][0]).toBe('call-one');
    expect(lookup).not.toHaveBeenCalled();
  });
  it('records a missed call without closing the event', async () => {
    const { service, query, transaction, lookup } = fixture();
    query.mockResolvedValueOnce({ rows: [call] });
    lookup.mockResolvedValue({ outcome: 'NO_ANSWER_OR_FAILED', durationSeconds: 0 });
    const sql = jest.fn().mockResolvedValue({ rowCount: 1, rows: [] });
    transaction.mockImplementation(async (work) => work({ query: sql }));
    await service.verifyDue();
    expect(sql).toHaveBeenCalledTimes(2);
    expect(sql.mock.calls[1][1]).toContain('NO_ANSWER_OR_FAILED');
  });
  it('does not close for an invalid or already closed contact and ignores stale observations', async () => {
    for (const [rowCount, target] of [
      [0, undefined],
      [1, { eligible: false, event_status: 'ESCALATED' }],
      [1, { eligible: true, event_status: 'CLOSED', emergency_contact_id: 'contact' }],
      [1, { eligible: true, event_status: 'ESCALATED', emergency_contact_id: null }],
    ] as const) {
      const { service, query, transaction, lookup } = fixture();
      query.mockResolvedValueOnce({ rows: [call] });
      lookup.mockResolvedValue({ outcome: 'ANSWERED_CONFIRMED', durationSeconds: 1 });
      const sql = jest
        .fn()
        .mockResolvedValueOnce({ rowCount: 1 })
        .mockResolvedValueOnce({ rowCount })
        .mockResolvedValueOnce({ rows: target ? [target] : [] });
      transaction.mockImplementation(async (work) => work({ query: sql }));
      await service.verifyDue();
      expect(sql).toHaveBeenCalledTimes(rowCount === 0 ? 2 : 3);
    }
  });
  it('retries unavailable status with a finite reconciliation deadline', async () => {
    const { service, query, lookup, transaction } = fixture();
    query.mockResolvedValueOnce({ rows: [call] });
    lookup.mockRejectedValue(new Error('unavailable'));
    await service.verifyDue();
    expect(transaction).not.toHaveBeenCalled();
    expect(query.mock.calls[1][1]).toEqual(['notification-one', 180]);
  });

  it.each([1, 0])(
    'closes only for a new authoritative confirmation (insert count %s)',
    async (rowCount) => {
      const { service, query, transaction, lookup } = fixture();
      query.mockResolvedValueOnce({ rows: [call] });
      lookup.mockResolvedValue({ outcome: 'ANSWERED_CONFIRMED', durationSeconds: 20 });
      const sql = jest
        .fn()
        .mockResolvedValueOnce({ rowCount: 1 })
        .mockResolvedValueOnce({ rowCount: 1 })
        .mockResolvedValueOnce({
          rows: [
            {
              eligible: true,
              event_id: 'event',
              event_status: 'ESCALATED',
              emergency_contact_id: 'contact',
              contact_name: 'A',
            },
          ],
        })
        .mockResolvedValueOnce({ rowCount });
      transaction.mockImplementation(async (work) => work({ query: sql }));
      await service.verifyDue();
      expect(sql).toHaveBeenCalledTimes(rowCount === 1 ? 7 : 4);
      if (rowCount) {
        expect(sql.mock.calls[4][0]).toContain("status='CLOSED'");
        expect(sql.mock.calls[5][1]).toEqual(['event', 'contact', 'A', 'notification-one', null]);
        expect(sql.mock.calls[6][0]).toContain("status='CONFIRMED'");
      }
    },
  );

  it('propagates database failure so an acknowledged call remains eligible for reconciliation', async () => {
    const { service, query, transaction, lookup } = fixture();
    query.mockResolvedValueOnce({ rows: [call] });
    lookup.mockResolvedValue({ outcome: 'ANSWERED_CONFIRMED', durationSeconds: 20 });
    transaction.mockRejectedValue(new Error('database down'));
    await expect(service.verifyDue()).rejects.toThrow('database down');
    expect(query).toHaveBeenCalledTimes(1);
  });
  it('uses a singleton fallback and limits the list to distinct valid mobile numbers', () => {
    expect(readEvoicePhones(undefined, '+84901234567')).toEqual(['+84901234567']);
    expect(readEvoicePhones('+84901234567,+84901234567,+84901234568')).toEqual([
      '+84901234567',
      '+84901234568',
    ]);
    expect(() => readEvoicePhones('114')).toThrow();
    expect(() => readEvoicePhones('+84901234567,+84901234568,+84901234569,+84901234560')).toThrow();
  });
});

describe('eVoice fan-out', () => {
  const payload = {
    notificationId: 'one',
    eventId: 'event',
    ownerScopeId: 'owner',
    expectedEventVersion: 2,
    channel: 'CONNECT_CALL' as const,
  };
  it.each([0, 1, 3])('creates independent jobs for %s opted-in members', async (count) => {
    const contacts = Array.from({ length: count }, (_, i) => ({
      id: `member-${i}`,
      registration_id: `registration-${i}`,
    }));
    const query = jest
      .fn()
      .mockResolvedValueOnce({ rows: contacts })
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({ rows: [{ id: 'two' }, { id: 'three' }] });
    const result = await expandEvoiceIntent({ query } as unknown as PoolClient, payload, [
      '+84901234567',
    ]);
    expect(query.mock.calls[0][1]).toEqual(['owner', ['+84901234567'], 'event', 3]);
    expect(query.mock.calls[1][1]).toEqual([
      'one',
      contacts[0]?.id ?? null,
      contacts[0]?.registration_id ?? null,
    ]);
    expect(result.map((call) => call.notificationId)).toEqual(
      count === 3 ? ['one', 'two', 'three'] : ['one'],
    );
  });
});
