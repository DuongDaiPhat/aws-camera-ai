import { ConfigService } from '@nestjs/config';
import type { DatabaseService } from '../../../src/database/database.service';
import { PhoneOtpProvider } from '../../../src/notification-cloud/phone-otp.provider';
import { PhoneNotificationSettingsService } from '../../../src/notification-cloud/phone-notification-settings.service';

const config = new ConfigService({
  ESMS_OTP_ENABLED: 'true',
  ESMS_OTP_API_KEY: 'dummy-key',
  ESMS_OTP_SECRET_KEY: 'dummy-secret',
  ESMS_OTP_BRANDNAME: 'Test',
  ESMS_OTP_TEMPLATE: '{OTP} test code',
  PHONE_OTP_HMAC_SECRET: 'test-only-hmac-key-32-characters-long',
});
const phone = '+84901234567';
const user = 'member-one';

describe('PhoneOtpProvider', () => {
  afterEach(() => jest.restoreAllMocks());

  it('sends only to a Vietnamese mobile using the configured approved template and HTTPS POST', async () => {
    const provider = new PhoneOtpProvider(config);
    const fetcher = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify({ CodeResult: '100', SMSID: 'accepted' })));
    await provider.send(phone, '012345', 'request-one');
    expect(fetcher).toHaveBeenCalledWith(
      expect.stringMatching(/^https:\/\/rest\.esms\.vn\//),
      expect.objectContaining({
        method: 'POST',
        redirect: 'error',
        body: expect.stringContaining('012345 test code'),
      }),
    );
    expect(JSON.parse(String(fetcher.mock.calls[0][1]?.body))).toMatchObject({
      Phone: '0901234567',
      RequestId: 'request-one',
      SmsType: '2',
      Sandbox: '0',
    });
    await expect(provider.send('114', '012345', 'request-two')).rejects.toThrow();
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(provider.hash(user, 'request-one', '012345')).toMatch(/^[0-9a-f]{64}$/);
    expect(provider.hash(user, 'request-one', '012345')).not.toBe(
      provider.hash(user, 'request-two', '012345'),
    );
  });

  it.each([{ CodeResult: '104' }, { CodeResult: '100' }, null, { CodeResult: '100', SMSID: '' }])(
    'rejects unaccepted SMS responses',
    async (body) => {
      jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify(body)));
      await expect(new PhoneOtpProvider(config).send(phone, '123456', 'one')).rejects.toThrow();
    },
  );

  it('rejects HTTP errors and disabled configuration', async () => {
    const fetcher = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('', { status: 503 }));
    await expect(new PhoneOtpProvider(config).send(phone, '123456', 'one')).rejects.toThrow();
    expect(new PhoneOtpProvider(new ConfigService({})).enabled).toBe(false);
    await expect(
      new PhoneOtpProvider(new ConfigService({})).send(phone, '123456', 'one'),
    ).rejects.toThrow();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});

describe('OTP registration and checks', () => {
  const limits = { total: 0, user_count: 0, phone_count: 0, failures: 0, recent: false };
  function fixture() {
    const provider = new PhoneOtpProvider(config);
    const send = jest.spyOn(provider, 'send').mockResolvedValue(undefined);
    const row = {
      phone,
      call_enabled: true,
      otp_verified_at: null as Date | null,
      otp_sent_at: null as Date | null,
      code_hash: null as string | null,
      registration_id: 'old',
      requested_at: new Date(),
      code_attempts: 0,
    };
    const clientQuery = jest.fn(async (sql: string, args?: unknown[]) => {
      if (sql.startsWith('SELECT id FROM users')) return { rows: [{ id: user }] };
      if (sql.startsWith('SELECT * FROM user_phone')) return { rows: [row] };
      if (sql.startsWith('SELECT count(*)')) return { rows: [limits] };
      if (sql.includes('SET registration_id=$2')) {
        row.registration_id = String(args?.[1]);
        row.code_hash = String(args?.[2]);
        row.requested_at = new Date();
        row.otp_sent_at = null;
      }
      if (sql.includes('SET verified_at=clock_timestamp()')) {
        row.otp_verified_at = new Date();
        row.code_hash = null;
        row.otp_sent_at = null;
      }
      if (sql.includes('SET code_attempts=code_attempts+1')) row.code_attempts++;
      return { rows: [] };
    });
    const query = jest.fn(async (sql: string) => {
      if (sql.includes('SET otp_sent_at=')) row.otp_sent_at = new Date();
      if (sql.includes('SET code_hash=NULL')) row.code_hash = null;
      return { rows: [{ ...row, account_phone: phone }] };
    });
    const db = {
      query,
      transaction: jest.fn(async (work) => work({ query: clientQuery })),
    } as unknown as DatabaseService;
    return {
      service: new PhoneNotificationSettingsService(db, config, provider),
      send,
      row,
      clientQuery,
      query,
    };
  }

  it('reserves the challenge, sends it, checks a wrong code, verifies once, and blocks replay', async () => {
    const { service, send, row, clientQuery } = fixture();
    expect(await service.requestOtp(user)).toMatchObject({ otpSent: true, status: 'PENDING' });
    const code = send.mock.calls[0][1];
    expect(row.code_hash).not.toBe(code);
    await expect(service.verify(user, code === '111111' ? '222222' : '111111')).rejects.toThrow();
    expect(row.code_attempts).toBe(1);
    expect(clientQuery).toHaveBeenCalledWith(
      expect.stringContaining('failed_attempts=failed_attempts+1'),
      [row.registration_id],
    );
    expect(await service.verify(user, code)).toMatchObject({ status: 'VERIFIED', otpSent: false });
    await expect(service.verify(user, code)).rejects.toThrow();
    await service.requestOtp(user);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('does not verify an expired, unsent, or failed-provider challenge', async () => {
    const { service, send, row } = fixture();
    send.mockRejectedValueOnce(new Error('provider down'));
    await expect(service.requestOtp(user)).rejects.toMatchObject({ status: 503 });
    expect(row.code_hash).toBeNull();
    await service.requestOtp(user);
    const code = send.mock.calls[1][1];
    row.requested_at = new Date(Date.now() - 6 * 60_000);
    await expect(service.verify(user, code)).rejects.toMatchObject({ status: 400 });
    row.call_enabled = false;
    await expect(service.requestOtp(user)).rejects.toMatchObject({ status: 400 });
  });

  it.each([
    { total: 30 },
    { user_count: 5 },
    { phone_count: 5 },
    { failures: 5 },
    { recent: true },
  ])('enforces the durable OTP request budgets', async (override) => {
    const { service, clientQuery, send } = fixture();
    const original = clientQuery.getMockImplementation()!;
    clientQuery.mockImplementation(async (sql, args) =>
      sql.startsWith('SELECT count(*)')
        ? { rows: [{ ...limits, ...override }] }
        : original(sql, args),
    );
    await expect(service.requestOtp(user)).rejects.toMatchObject({ status: 429 });
    expect(send).not.toHaveBeenCalled();
  });

  it('enforces the failed verification budget across resends', async () => {
    const { service, clientQuery, send } = fixture();
    await service.requestOtp(user);
    const original = clientQuery.getMockImplementation()!;
    clientQuery.mockImplementation(async (sql, args) =>
      sql.startsWith('SELECT count(*)')
        ? { rows: [{ ...limits, failures: 5 }] }
        : original(sql, args),
    );
    await expect(service.verify(user, send.mock.calls[0][1])).rejects.toMatchObject({
      status: 429,
    });
  });
});
