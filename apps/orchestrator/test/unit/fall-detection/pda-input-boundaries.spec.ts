import { ConfigService } from '@nestjs/config';
import { hash } from 'argon2';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { Argon2PasswordHasher } from '../../../src/auth/argon2-password-hasher';
import { LoginDto } from '../../../src/auth/dto/login.dto';
import { MediaMtxService } from '../../../src/camera-sources/media-mtx.service';
import { TestRtspSourceDto } from '../../../src/cameras/dto/test-rtsp-source.dto';
import { UpdateCameraDto } from '../../../src/cameras/dto/update-camera.dto';
import { ALERT_PHONE, normalizePhoneE164Input } from '../../../src/common/phone';
import { ListEventsQueryDto } from '../../../src/events/dto/list-events-query.dto';
import { HouseholdAiModulesDto } from '../../../src/household/household.dto';

function invalidFields<T extends object>(dto: new () => T, input: object): string[] {
  return validateSync(plainToInstance(dto, input), {
    whitelist: true,
    forbidNonWhitelisted: true,
  }).map((error) => error.property);
}

describe('PDA workbook input boundaries', () => {
  const email = 'viewer@example.test';
  const password = 'fixture-password';
  const validModules = {
    m1Face: true,
    m2aFall: true,
    m3Fire: true,
    m4Zone: true,
    m5Wellness: true,
  };

  it.each([
    ['PDA-JWT-004', { password }, ['email']],
    ['PDA-JWT-004-02', { email }, ['password']],
    ['PDA-JWT-004-03', {}, ['email', 'password']],
    ['PDA-JWT-004-04', { email, password: '' }, ['password']],
    ['PDA-JWT-004-05', { email, password: 12345678 }, ['password']],
    ['PDA-JWT-005', { email: 'viewer.example', password }, ['email']],
    ['PDA-JWT-005-02', { email: 42, password }, ['email']],
    ['PDA-JWT-005-03', { email: null, password }, ['email']],
    ['PDA-JWT-006', { email, password: 'a'.repeat(7) }, ['password']],
    ['PDA-JWT-006-02', { email, password: 'a'.repeat(8) }, []],
    ['PDA-JWT-006-03', { email, password: 'a'.repeat(128) }, []],
    ['PDA-JWT-006-04', { email, password: 'a'.repeat(129) }, ['password']],
  ])('%s validates the login DTO', (_id, input, invalid) => {
    expect(invalidFields(LoginDto, input)).toEqual(invalid);
  });

  it.each([
    ['PDA-EVT-002', { pageSize: '1' }, []],
    ['PDA-EVT-002-02', { pageSize: '100' }, []],
    ['PDA-EVT-003', { page: '0' }, ['page']],
    ['PDA-EVT-003-02', { page: '1.5' }, ['page']],
    ['PDA-EVT-003-03', { pageSize: '0' }, ['pageSize']],
    ['PDA-EVT-003-04', { pageSize: '101' }, ['pageSize']],
    ['PDA-EVT-003-05', { pageSize: 'abc' }, ['pageSize']],
    ['PDA-EVT-006', { cameraId: 'abc' }, ['cameraId']],
    ['PDA-EVT-006-02', { from: 'abc' }, ['from']],
    ['PDA-EVT-006-03', { eventType: 'BAD' }, ['eventType']],
    ['PDA-EVT-006-04', { urgentFirst: 'maybe' }, ['urgentFirst']],
  ])('%s validates event queries', (_id, input, invalid) => {
    expect(invalidFields(ListEventsQueryDto, input)).toEqual(invalid);
  });

  it.each([
    ['PDA-CAM-004', 0, ['fps']],
    ['PDA-CAM-004-02', 1, []],
    ['PDA-CAM-004-03', 30, []],
    ['PDA-CAM-004-04', 31, ['fps']],
    ['PDA-CAM-004-05', 1.5, ['fps']],
  ])('%s validates the camera FPS boundary', (_id, fps, invalid) => {
    expect(invalidFields(UpdateCameraDto, { fps })).toEqual(invalid);
  });

  it.each([
    ['PDA-CAM-009', 'https://camera.example.test/live', 'TCP', ['rtspUrl']],
    ['PDA-CAM-009-02', 'rtsp://', 'TCP', ['rtspUrl']],
    ['PDA-CAM-009-03', 'rtsp://camera.example.test/live', 'QUIC', ['transport']],
    ['PDA-CAM-008-02', 'rtsp://camera.example.test/live', 'UDP', []],
  ])('%s validates RTSP probe input', (_id, rtspUrl, transport, invalid) => {
    expect(invalidFields(TestRtspSourceDto, { rtspUrl, transport })).toEqual(invalid);
  });

  it.each([
    ['PDA-PHONE-003', '+1234567', false],
    ['PDA-PHONE-003-02', '+12345678', true],
    ['PDA-PHONE-003-03', '+123456789012345', true],
    ['PDA-PHONE-003-04', '+1234567890123456', false],
    ['PDA-PHONE-004', 'abc', false],
    ['PDA-PHONE-004-02', '+84-901-234-567', false],
  ])('%s checks the E.164 format', (_id, phone, accepted) => {
    expect(ALERT_PHONE.test(phone)).toBe(accepted);
  });

  it.each([
    ['PDA-PHONE-001', '0901234567', '+84901234567'],
    ['PDA-PHONE-002', '090 123 4567', '+84901234567'],
    ['PDA-PHONE-002-02', '+84 901 234 567', '+84901234567'],
    ['PDA-PHONE-002-03', '+12025550123', '+12025550123'],
    ['PDA-PHONE-006-02', '   ', null],
  ])('%s normalizes an individual phone input', (_id, input, expected) => {
    expect(normalizePhoneE164Input(input, null)).toBe(expected);
  });

  const { m4Zone: _missing, ...withoutZone } = validModules;
  it.each([
    ['PDA-AI-002', validModules, []],
    ['PDA-AI-003', withoutZone, ['m4Zone']],
    ['PDA-AI-003-02', { ...validModules, m1Face: null }, ['m1Face']],
    ['PDA-AI-003-03', { ...validModules, m5Wellness: 'false' }, ['m5Wellness']],
  ])('%s requires five boolean AI flags', (_id, input, invalid) => {
    expect(invalidFields(HouseholdAiModulesDto, input)).toEqual(invalid);
  });

  describe('Argon2 password verification', () => {
    let passwordHash: string;
    beforeAll(async () => {
      passwordHash = await hash(password);
    });

    it.each([
      ['PDA-JWT-008', password, true],
      ['PDA-JWT-008-02', 'another-fixture-password', false],
    ])('%s verifies the password against an Argon2 hash', async (_id, input, accepted) => {
      await expect(new Argon2PasswordHasher().verify(passwordHash, input)).resolves.toBe(accepted);
    });
  });
});

describe('PDA WebRTC read session timing', () => {
  const slug = 'cam_qa';
  const actor = 'viewer-qa';

  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(new Date('2026-01-01T00:00:00Z'));
  });

  afterEach(() => jest.useRealTimers());

  it.each([
    ['PDA-LIVE-002', 119_999, true],
    ['PDA-LIVE-002-02', 120_000, false],
  ])('%s checks the exact token expiry boundary', (_id, elapsed, accepted) => {
    const service = new MediaMtxService(new ConfigService());
    const session = service.createBrowserReadSession(slug, actor);
    const token = new URL(session.streamUrl).searchParams.get('token')!;
    jest.advanceTimersByTime(elapsed);
    expect(service.verifyBrowserReadSession(slug, token)).toBe(accepted);
  });

  it.each([
    ['PDA-LIVE-003', 89_000, true],
    ['PDA-LIVE-003-02', 90_000, false],
  ])('%s reuses a token only outside its renewal window', (_id, elapsed, reused) => {
    const service = new MediaMtxService(new ConfigService());
    const before = service.createBrowserReadSession(slug, actor);
    jest.advanceTimersByTime(elapsed);
    const after = service.createBrowserReadSession(slug, actor);
    expect(after.streamUrl === before.streamUrl).toBe(reused);
  });
});
