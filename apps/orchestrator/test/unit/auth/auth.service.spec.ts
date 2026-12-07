import { createHash } from 'node:crypto';
import { HttpException, HttpStatus } from '@nestjs/common';
import { AuthService } from '../../../src/auth/auth.service';
import { JwtTokenService } from '../../../src/auth/jwt-token.service';
import type {
  AuthRepository,
  AuthUser,
  ClientContext,
  PasswordHasher,
  RefreshTokenRecord,
  TokenPair,
  TokenService,
} from '../../../src/auth/auth.types';

const NOW = new Date('2026-09-17T01:00:00.000Z');
const CLIENT_CONTEXT: ClientContext = {
  ipAddress: '127.0.0.1',
  userAgent: 'Jest',
};

const LOGIN = { email: 'admin@camerai.local', password: 'Admin@12345' };

function tokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function createUser(overrides: Partial<AuthUser> = {}): AuthUser {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    email: 'admin@camerai.local',
    passwordHash: 'valid-password-hash',
    fullName: 'Quản trị CameraAI',
    role: 'ADMIN',
    isActive: true,
    failedLoginCount: 0,
    lockedUntil: null,
    lastLoginAt: null,
    createdAt: new Date('2026-09-01T00:00:00.000Z'),
    ...overrides,
  };
}

class InMemoryAuthRepository implements AuthRepository {
  user: AuthUser | null = createUser();
  auditActions: string[] = [];
  refreshTokens: RefreshTokenRecord[] = [];
  activeRefreshToken: RefreshTokenRecord | null = null;
  didRotateRefreshToken = false;
  rotationAvailable = true;
  revokedTokenHash: string | null = null;

  async findUserByEmail(email: string): Promise<AuthUser | null> {
    return this.user?.email === email ? { ...this.user } : null;
  }

  async clearExpiredLock(userId: string): Promise<void> {
    if (this.user?.id === userId) {
      this.user.failedLoginCount = 0;
      this.user.lockedUntil = null;
    }
  }

  async recordFailedLogin(userId: string): Promise<number> {
    if (this.user?.id !== userId) return 0;
    this.user.failedLoginCount += 1;
    return this.user.failedLoginCount;
  }

  async lockUser(userId: string, lockedUntil: Date, context: ClientContext): Promise<void> {
    if (this.user?.id === userId) this.user.lockedUntil = lockedUntil;
    this.auditActions.push(`LOGIN_LOCKED:${context.ipAddress ?? 'unknown'}`);
  }

  async recordSuccessfulLogin(userId: string, context: ClientContext): Promise<Date> {
    if (this.user?.id === userId) {
      this.user.failedLoginCount = 0;
      this.user.lastLoginAt = NOW;
    }
    this.auditActions.push(`LOGIN_SUCCESS:${context.ipAddress ?? 'unknown'}`);
    return NOW;
  }

  async saveRefreshToken(record: RefreshTokenRecord): Promise<void> {
    this.refreshTokens.push(record);
  }

  async findActiveRefreshToken(
    hash: string,
  ): Promise<(RefreshTokenRecord & { user: AuthUser }) | null> {
    if (
      this.activeRefreshToken?.tokenHash !== hash ||
      this.activeRefreshToken.expiresAt <= NOW ||
      !this.user?.isActive
    )
      return null;
    return { ...this.activeRefreshToken, user: { ...this.user } };
  }

  async rotateRefreshToken(
    currentTokenId: string,
    nextToken: RefreshTokenRecord,
  ): Promise<boolean> {
    if (!this.rotationAvailable || this.activeRefreshToken?.id !== currentTokenId) return false;
    this.didRotateRefreshToken = true;
    this.activeRefreshToken = nextToken;
    return true;
  }

  async revokeRefreshToken(tokenHash: string): Promise<void> {
    this.revokedTokenHash = tokenHash;
  }
}

class StubPasswordHasher implements PasswordHasher {
  async verify(hash: string, plainText: string): Promise<boolean> {
    return hash === 'valid-password-hash' && plainText === 'Admin@12345';
  }
}

class StubTokenService implements TokenService {
  issueTokenPair(): TokenPair {
    return {
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      accessExpiresInSeconds: 3600,
      refreshExpiresAt: new Date('2026-09-24T01:00:00.000Z'),
      refreshTokenId: '22222222-2222-4222-8222-222222222222',
    };
  }

  verifyAccessToken(): never {
    throw new Error('Không dùng trong test này');
  }

  verifyRefreshToken(token: string): ReturnType<TokenService['verifyRefreshToken']> {
    if (token !== 'valid-refresh') throw new Error('Refresh token không hợp lệ');
    return {
      sub: '11111111-1111-4111-8111-111111111111',
      email: 'admin@camerai.local',
      role: 'ADMIN' as const,
      tokenType: 'refresh' as const,
      jti: '33333333-3333-4333-8333-333333333333',
    };
  }
}

function createService(repository: InMemoryAuthRepository): AuthService {
  return new AuthService(
    repository,
    new StubPasswordHasher(),
    new StubTokenService(),
    { maxLoginAttempts: 5, lockDurationMinutes: 15 },
    () => NOW,
  );
}

async function expectHttpStatus(action: Promise<unknown>, status: number): Promise<void> {
  try {
    await action;
    throw new Error('Lẽ ra yêu cầu phải thất bại');
  } catch (error: unknown) {
    expect(error).toBeInstanceOf(HttpException);
    expect((error as HttpException).getStatus()).toBe(status);
  }
}

describe('AuthService.login', () => {
  it('cấp access token một giờ, lưu refresh token và ghi audit khi mật khẩu đúng', async () => {
    const repository = new InMemoryAuthRepository();
    const service = createService(repository);

    const result = await service.login(LOGIN, CLIENT_CONTEXT);

    expect(result.accessToken).toBe('access-token');
    expect(result.refreshToken).toBe('refresh-token');
    expect(result.expiresIn).toBe(3600);
    expect(result.user).toEqual({
      id: createUser().id,
      email: LOGIN.email,
      fullName: 'Quản trị CameraAI',
      role: 'ADMIN',
      isActive: true,
      lastLoginAt: '2026-09-17T01:00:00.000Z',
      createdAt: '2026-09-01T00:00:00.000Z',
    });
    expect(repository.refreshTokens).toHaveLength(1);
    expect(repository.auditActions).toContain('LOGIN_SUCCESS:127.0.0.1');
  });

  it('PDA-JWT-003 trims the email and looks it up case-insensitively', async () => {
    const repository = new InMemoryAuthRepository();
    repository.user = createUser({ email: 'viewer@qa.example', role: 'VIEWER' });
    const lookup = jest.spyOn(repository, 'findUserByEmail');

    await expect(
      createService(repository).login({ ...LOGIN, email: ' Viewer@QA.Example ' }, CLIENT_CONTEXT),
    ).resolves.toMatchObject({ user: { email: 'viewer@qa.example', role: 'VIEWER' } });
    expect(lookup).toHaveBeenCalledWith('viewer@qa.example');
  });

  it('trả 401 trong năm lần nhập sai đầu tiên', async () => {
    const repository = new InMemoryAuthRepository();
    const service = createService(repository);

    for (let attempt = 1; attempt <= 5; attempt += 1) {
      await expectHttpStatus(
        service.login({ email: 'admin@camerai.local', password: 'wrong-password' }, CLIENT_CONTEXT),
        HttpStatus.UNAUTHORIZED,
      );
    }

    expect(repository.user?.failedLoginCount).toBe(5);
    expect(repository.auditActions).not.toContain('LOGIN_LOCKED:127.0.0.1');
    expect(repository.refreshTokens).toEqual([]);
  });

  it('PDA-JWT-009 locks the next attempt after the failure counter reaches the threshold', async () => {
    const repository = new InMemoryAuthRepository();
    repository.user = createUser({ failedLoginCount: 4 });
    const service = createService(repository);

    await expectHttpStatus(
      service.login({ ...LOGIN, password: 'wrong-password' }, CLIENT_CONTEXT),
      HttpStatus.UNAUTHORIZED,
    );
    expect(repository.user?.failedLoginCount).toBe(5);
    expect(repository.user?.lockedUntil).toBeNull();

    await expectHttpStatus(service.login(LOGIN, CLIENT_CONTEXT), 423);

    expect(repository.user?.lockedUntil?.toISOString()).toBe('2026-09-17T01:15:00.000Z');
    expect(repository.auditActions).toContain('LOGIN_LOCKED:127.0.0.1');
    expect(repository.refreshTokens).toEqual([]);
  });

  it('PDA-JWT-010 keeps the account locked one millisecond before expiry', async () => {
    const repository = new InMemoryAuthRepository();
    const lockedUntil = new Date(NOW.getTime() + 1);
    repository.user = createUser({ failedLoginCount: 5, lockedUntil });
    await expectHttpStatus(
      createService(repository).login(
        { email: 'admin@camerai.local', password: 'Admin@12345' },
        CLIENT_CONTEXT,
      ),
      423,
    );
    expect(repository.user?.lockedUntil).toEqual(lockedUntil);
    expect(repository.refreshTokens).toEqual([]);
  });

  it('PDA-JWT-010-02 clears the failure count when the lock expires exactly now', async () => {
    const repository = new InMemoryAuthRepository();
    repository.user = createUser({ failedLoginCount: 5, lockedUntil: NOW });
    const session = await createService(repository).login(
      { email: 'admin@camerai.local', password: 'Admin@12345' },
      CLIENT_CONTEXT,
    );
    expect(session.accessToken).toBe('access-token');
    expect(repository.user).toMatchObject({ failedLoginCount: 0, lockedUntil: null });
    expect(repository.refreshTokens).toHaveLength(1);
  });

  it.each([
    { description: 'absent', user: null },
    { description: 'disabled', user: createUser({ isActive: false }) },
    { description: 'Cognito-only', user: createUser({ passwordHash: null }) },
  ])('rejects $description users without recording a successful session', async ({ user }) => {
    const repository = new InMemoryAuthRepository();
    repository.user = user;

    await expect(createService(repository).login(LOGIN, CLIENT_CONTEXT)).rejects.toMatchObject({
      status: 401,
      response: { error: { code: 'INVALID_CREDENTIALS' } },
    });
    expect(repository.refreshTokens).toEqual([]);
    expect(repository.auditActions).toEqual([]);
    expect(repository.user?.failedLoginCount ?? 0).toBe(0);
  });
});

describe('AuthService refresh và logout', () => {
  it('UT-ORCH-AUTH-004 rotates a signed refresh token and rejects its replay', async () => {
    const repository = new InMemoryAuthRepository();
    const tokens = new JwtTokenService({
      secret: 'test-only-refresh-signing-key-at-least-32-characters',
      accessTtlSeconds: 3600,
      refreshTtlSeconds: 604800,
    });
    const oldPair = tokens.issueTokenPair(createUser());
    repository.activeRefreshToken = {
      id: oldPair.refreshTokenId,
      userId: createUser().id,
      tokenHash: tokenHash(oldPair.refreshToken),
      expiresAt: new Date('2026-09-24T01:00:00.000Z'),
    };
    const service = new AuthService(
      repository,
      new StubPasswordHasher(),
      tokens,
      { maxLoginAttempts: 5, lockDurationMinutes: 15 },
      () => NOW,
    );

    const result = await service.refresh(oldPair.refreshToken);

    expect(result.accessToken).not.toBe(oldPair.accessToken);
    expect(result.expiresIn).toBe(3600);
    expect(result.refreshToken).not.toBe(oldPair.refreshToken);
    expect(tokens.verifyAccessToken(result.accessToken)).toMatchObject({ sub: createUser().id });
    expect(repository.activeRefreshToken).toMatchObject({
      userId: createUser().id,
      tokenHash: tokenHash(result.refreshToken),
      id: tokens.verifyRefreshToken(result.refreshToken).jti,
    });
    await expect(service.refresh(oldPair.refreshToken)).rejects.toMatchObject({
      status: 401,
      response: { error: { code: 'INVALID_REFRESH_TOKEN' } },
    });
  });

  it.each([
    { description: 'different token id', token: 'valid-refresh', record: { id: 'other-token' } },
    { description: 'different user id', token: 'valid-refresh', record: { userId: 'other-user' } },
    { description: 'unparseable token', token: 'malformed', record: {} },
    { description: 'token expiring now', token: 'valid-refresh', record: { expiresAt: NOW } },
  ])('does not rotate a refresh token with $description', async ({ token, record }) => {
    const repository = new InMemoryAuthRepository();
    repository.activeRefreshToken = {
      id: '33333333-3333-4333-8333-333333333333',
      userId: createUser().id,
      tokenHash: tokenHash('valid-refresh'),
      expiresAt: new Date('2026-09-24T01:00:00.000Z'),
      ...record,
    };

    await expect(createService(repository).refresh(token)).rejects.toMatchObject({
      status: 401,
      response: { error: { code: 'INVALID_REFRESH_TOKEN' } },
    });
    expect(repository.didRotateRefreshToken).toBe(false);
  });

  it('rejects refresh after another request wins the rotation', async () => {
    const repository = new InMemoryAuthRepository();
    repository.rotationAvailable = false;
    const original = {
      id: '33333333-3333-4333-8333-333333333333',
      userId: createUser().id,
      tokenHash: tokenHash('valid-refresh'),
      expiresAt: new Date('2026-09-24T01:00:00.000Z'),
    };
    repository.activeRefreshToken = original;

    await expect(createService(repository).refresh('valid-refresh')).rejects.toMatchObject({
      status: 401,
      response: { error: { code: 'INVALID_REFRESH_TOKEN' } },
    });
    expect(repository.activeRefreshToken).toBe(original);
  });

  it('thu hồi refresh token khi đăng xuất', async () => {
    const repository = new InMemoryAuthRepository();
    const service = createService(repository);

    await service.logout('valid-refresh');

    expect(repository.revokedTokenHash).toMatch(/^[a-f0-9]{64}$/);
  });
});

describe('AuthService.getCurrentUser', () => {
  it('reads the current profile case-insensitively and preserves an absent last login', async () => {
    await expect(
      createService(new InMemoryAuthRepository()).getCurrentUser('ADMIN@CAMERAI.LOCAL'),
    ).resolves.toMatchObject({ email: LOGIN.email, lastLoginAt: null });
  });

  it('rejects a profile when the account was disabled', async () => {
    const repository = new InMemoryAuthRepository();
    repository.user = createUser({ isActive: false });
    await expect(createService(repository).getCurrentUser(LOGIN.email)).rejects.toMatchObject({
      status: 401,
      response: { error: { code: 'INVALID_CREDENTIALS' } },
    });
  });
});
