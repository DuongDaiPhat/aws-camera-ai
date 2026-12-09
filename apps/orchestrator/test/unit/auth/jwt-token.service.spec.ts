import { sign, TokenExpiredError } from 'jsonwebtoken';
import { JwtTokenService } from '../../../src/auth/jwt-token.service';
import type { AuthUser } from '../../../src/auth/auth.types';

const USER: AuthUser = {
  id: '11111111-1111-4111-8111-111111111111',
  email: 'admin@camerai.local',
  passwordHash: 'hash',
  fullName: 'Quản trị CameraAI',
  role: 'ADMIN',
  isActive: true,
  failedLoginCount: 0,
  lockedUntil: null,
  lastLoginAt: null,
  createdAt: new Date('2026-09-01T00:00:00.000Z'),
};

const TEST_SECRET = 'test-secret-has-at-least-thirty-two-characters';

describe('JwtTokenService', () => {
  const service = new JwtTokenService({
    secret: TEST_SECRET,
    accessTtlSeconds: 3600,
    refreshTtlSeconds: 604800,
  });

  it('cấp access và refresh token có đúng loại cùng thời hạn access một giờ', () => {
    const tokens = service.issueTokenPair(USER);

    expect(service.verifyAccessToken(tokens.accessToken)).toMatchObject({
      sub: USER.id,
      tokenType: 'access',
      role: 'ADMIN',
    });
    expect(service.verifyRefreshToken(tokens.refreshToken)).toMatchObject({
      sub: USER.id,
      tokenType: 'refresh',
    });
    expect(tokens.accessExpiresInSeconds).toBe(3600);
    expect(tokens.refreshExpiresAt.getTime()).toBeGreaterThan(Date.now());
  });

  it('không chấp nhận refresh token thay cho access token', () => {
    const tokens = service.issueTokenPair(USER);

    expect(() => service.verifyAccessToken(tokens.refreshToken)).toThrow('Sai loại JWT.');
  });

  it('từ chối secret ngắn khi khởi động', () => {
    expect(
      () =>
        new JwtTokenService({
          secret: 'too-short',
          accessTtlSeconds: 3600,
          refreshTtlSeconds: 604800,
        }),
    ).toThrow('JWT_SECRET phải có ít nhất 32 ký tự.');
  });

  const validClaims = {
    sub: USER.id,
    jti: 'token-id',
    email: USER.email,
    role: 'VIEWER',
    tokenType: 'access',
  };

  function signedToken(overrides: Record<string, unknown> = {}): string {
    return sign({ ...validClaims, ...overrides }, TEST_SECRET, {
      audience: 'camerai-dashboard',
      issuer: 'camerai-orchestrator',
      algorithm: 'HS256',
    });
  }

  it.each([
    { description: 'thiếu subject', overrides: { sub: undefined } },
    { description: 'thiếu token id', overrides: { jti: undefined } },
    { description: 'email không phải kiểu chuỗi', overrides: { email: 123 } },
    { description: 'role không hợp lệ', overrides: { role: 'OWNER' } },
  ])('từ chối JWT có chữ ký hợp lệ nhưng $description', ({ overrides }) => {
    expect(() => service.verifyAccessToken(signedToken(overrides))).toThrow(
      'JWT thiếu claim bắt buộc.',
    );
  });

  it.each(['CAREGIVER', 'VIEWER'] as const)('giữ nguyên vai trò %s đã được ký', (role) => {
    expect(service.verifyAccessToken(signedToken({ role }))).toMatchObject({ role, sub: USER.id });
  });

  it('từ chối refresh token đã ký đúng tại thời điểm hết hạn', () => {
    const clock = jest.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
    try {
      const token = signedToken({ tokenType: 'refresh', exp: 1_800_000_001 });
      expect(service.verifyRefreshToken(token)).toMatchObject({ tokenType: 'refresh' });
      clock.mockReturnValue(1_800_000_001_000);
      expect(() => service.verifyRefreshToken(token)).toThrow(TokenExpiredError);
    } finally {
      clock.mockRestore();
    }
  });
});
