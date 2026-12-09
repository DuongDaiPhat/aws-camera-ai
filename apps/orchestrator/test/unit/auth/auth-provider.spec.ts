import { ConfigModule, ConfigService } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import {
  ConflictException,
  ForbiddenException,
  UnauthorizedException,
  ValidationPipe,
  type INestApplication,
} from '@nestjs/common';
import { AuthModule } from '../../../src/auth/auth.module';
import { AuthService } from '../../../src/auth/auth.service';
import { AuthController } from '../../../src/auth/auth.controller';
import {
  AUTH_POLICY,
  JWT_CONFIG,
  TOKEN_SERVICE,
  type TokenService,
} from '../../../src/auth/auth.types';
import { readAuthSettings } from '../../../src/auth/auth.config';
import { CognitoTokenService } from '../../../src/auth/cognito-token.service';
import { CognitoVerifierService } from '../../../src/auth/cognito-verifier.service';
import { JwtTokenService } from '../../../src/auth/jwt-token.service';
import { DatabaseModule, PG_POOL } from '../../../src/database/database.module';
import { DatabaseService } from '../../../src/database/database.service';

function config(values: Record<string, string>): ConfigService {
  return {
    get: (key: string) => values[key],
    getOrThrow: (key: string) => {
      if (values[key] === undefined) throw new Error(`Missing ${key}`);
      return values[key];
    },
  } as ConfigService;
}

const cognito = {
  AUTH_PROVIDER: 'cognito',
  COGNITO_USER_POOL_ID: 'ap-southeast-1_Lab123',
  COGNITO_CLIENT_ID: 'labclient123',
  COGNITO_DOMAIN: 'https://camerai-lab.auth.ap-southeast-1.amazoncognito.com',
};
const local = {
  JWT_SECRET: 'test-only-secret-at-least-32-characters-long',
  JWT_ACCESS_TTL: '3600',
  JWT_REFRESH_TTL: '604800',
  LOGIN_MAX_ATTEMPTS: '5',
  LOGIN_LOCK_MINUTES: '15',
};

async function boot(values: Record<string, string>): Promise<TestingModule> {
  const query = jest.fn();
  return Test.createTestingModule({
    imports: [
      ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
      DatabaseModule,
      AuthModule,
    ],
  })
    .overrideProvider(ConfigService)
    .useValue(config(values))
    .overrideProvider(PG_POOL)
    .useValue({ end: jest.fn() })
    .overrideProvider(DatabaseService)
    .useValue({
      query,
      transaction: (work: (client: { query: typeof query }) => Promise<unknown>) => work({ query }),
    })
    .compile();
}

describe('Cấu hình triển khai AUTH_PROVIDER', () => {
  it('khởi động chế độ JWT mặc định mà không cần cấu hình Cognito', async () => {
    const module = await boot(local);
    await module.init();
    expect(module.get(TOKEN_SERVICE)).toBeInstanceOf(JwtTokenService);
    expect(module.get(AuthController).getAuthConfig()).toEqual({ provider: 'jwt' });
    await module.close();
  });

  it('khởi động Cognito không cần biến JWT hoặc LOGIN và vô hiệu hóa cấp phát token cục bộ', async () => {
    const module = await boot(cognito);
    await module.init();
    expect(module.get(TOKEN_SERVICE)).toBeInstanceOf(CognitoTokenService);
    expect(module.get(JWT_CONFIG)).toBeNull();
    expect(module.get(AUTH_POLICY)).toBeNull();
    const service = module.get(AuthService);
    await expect(
      service.login(
        { email: 'a@test.invalid', password: 'unused' },
        { ipAddress: null, userAgent: null },
      ),
    ).rejects.toBeInstanceOf(ConflictException);
    await expect(service.refresh('old-local-refresh')).rejects.toBeInstanceOf(ConflictException);
    const published = module.get(AuthController).getAuthConfig();
    expect(published.provider).toBe('cognito');
    expect(JSON.stringify(published)).not.toContain('JWT_SECRET');
    await module.close();
  });

  it('từ chối provider không xác định và cấu hình được chọn không đầy đủ', async () => {
    expect(() => readAuthSettings(config({ AUTH_PROVIDER: 'typo' }))).toThrow('AUTH_PROVIDER');
    await expect(boot({ AUTH_PROVIDER: 'cognito' })).rejects.toThrow('COGNITO_USER_POOL_ID');
    await expect(boot({ AUTH_PROVIDER: 'jwt' })).rejects.toThrow();
  });

  it('từ chối Cognito pool id không hợp lệ trước khi tạo verifier', () => {
    expect(() =>
      readAuthSettings(config({ ...cognito, COGNITO_USER_POOL_ID: 'missing-region' })),
    ).toThrow('COGNITO_USER_POOL_ID');
  });

  it.each([
    'http://example.test',
    'https://example.test/path',
    'https://example.test/?query=1',
    'https://example.test/#fragment',
    'https://user@example.test',
    'https://:password@example.test',
  ])('từ chối Cognito domain %s khi không phải là HTTPS origin', (domain) => {
    expect(() => readAuthSettings(config({ ...cognito, COGNITO_DOMAIN: domain }))).toThrow(
      'COGNITO_DOMAIN',
    );
  });

  it.each(['0', '-1', '1.5', 'invalid'])('từ chối giá trị JWT TTL %s không hợp lệ', async (ttl) => {
    await expect(boot({ ...local, JWT_ACCESS_TTL: ttl })).rejects.toThrow('JWT_ACCESS_TTL');
  });

  it('chế độ JWT từ chối token dạng Cognito thay vì fallback', async () => {
    const module = await boot(local);
    const tokens = module.get<TokenService>(TOKEN_SERVICE);
    expect(() => tokens.verifyAccessToken('cognito.invalid.signature')).toThrow();
    await module.close();
  });
});

describe('Quản lý tài khoản Cognito qua HTTP', () => {
  const actorId = '11111111-1111-4111-8111-111111111111';
  const authority = 'https://cognito-idp.ap-southeast-1.amazonaws.com/ap-southeast-1_Lab123';
  const target = {
    id: '22222222-2222-4222-8222-222222222222',
    email: 'member@example.org',
    fullName: 'Người dùng',
    role: 'VIEWER',
    isActive: true,
    createdAt: '2026-11-06T00:00:00.000Z',
    isCognitoLinked: true,
    cognitoEmail: 'member-login@example.org',
  };
  const actor = { ...target, id: actorId, role: 'ADMIN', email: 'admin@camerai.local' };
  const input = {
    email: 'new-user@example.org',
    fullName: 'Người dùng mới',
    cognitoSub: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
  };
  let app: INestApplication;
  let baseUrl: string;
  let query: jest.Mock;

  beforeAll(async () => {
    const module = await boot(cognito);
    query = module.get(DatabaseService).query as jest.Mock;
    jest
      .spyOn(module.get<TokenService>(TOKEN_SERVICE), 'verifyAccessToken')
      .mockImplementation(async (token) => {
        const roles = { admin: 'ADMIN', caregiver: 'CAREGIVER', viewer: 'VIEWER' } as const;
        const role = roles[token as keyof typeof roles];
        if (!role) throw new Error('Invalid test token');
        return { sub: actorId, email: 'actor@example.org', role, tokenType: 'access', jti: 'test' };
      });
    app = module.createNestApplication({ logger: false });
    app.setGlobalPrefix('api/v1');
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    await app.listen(0, '127.0.0.1');
    baseUrl = await app.getUrl();
  });

  beforeEach(() => query.mockReset());
  afterAll(async () => app?.close());

  function create(body: object, token?: string): Promise<Response> {
    return fetch(`${baseUrl}/api/v1/users`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token && { Authorization: `Bearer ${token}` }),
      },
      body: JSON.stringify(body),
    });
  }

  it.each([
    [undefined, 401],
    ['viewer', 403],
    ['caregiver', 403],
  ])('từ chối %s trước khi ghi tài khoản', async (token, status) => {
    expect((await create({ ...input, role: 'ADMIN' }, token)).status).toBe(status);
    expect(query).not.toHaveBeenCalled();
  });

  it.each(['VIEWER', 'CAREGIVER', 'ADMIN'])(
    'cho phép admin tạo tài khoản vai trò %s',
    async (role) => {
      const user = {
        id: '22222222-2222-4222-8222-222222222222',
        email: input.email,
        fullName: input.fullName,
        role,
        isActive: true,
        createdAt: '2026-11-06T00:00:00.000Z',
      };
      query.mockResolvedValue({ rows: [user] });
      const response = await create({ ...input, role }, 'admin');
      expect(response.status).toBe(201);
      expect(await response.json()).toEqual(user);
      expect(query).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO audit_logs'), [
        input.email,
        input.fullName,
        role,
        authority,
        input.cognitoSub,
        actorId,
        'admin@camerai.local',
      ]);
    },
  );

  it.each([
    { role: 'OWNER' },
    { cognitoSub: 'two parts' },
    { fullName: '   ' },
    { password: 'unexpected-password' },
    { cognitoIssuer: 'https://other.example.org' },
  ])('từ chối các trường không hợp lệ hoặc ngoài whitelist %j trước khi ghi', async (override) => {
    expect((await create({ ...input, role: 'VIEWER', ...override }, 'admin')).status).toBe(400);
    expect(query).not.toHaveBeenCalled();
  });

  it('trả về HTTP 409 Conflict khi tài khoản bị trùng', async () => {
    query.mockResolvedValue({ rows: [] });
    expect((await create({ ...input, role: 'VIEWER' }, 'admin')).status).toBe(409);
  });

  function list(token: string): Promise<Response> {
    return fetch(`${baseUrl}/api/v1/users?page=2&pageSize=10&role=VIEWER`, {
      headers: { Authorization: `Bearer ${token}` },
    });
  }

  function changeRole(id: string, body: object, token = 'admin'): Promise<Response> {
    return fetch(`${baseUrl}/api/v1/users/${id}/role`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  it.each(['viewer', 'caregiver'])(
    'từ chối liệt kê danh sách và đổi vai trò đối với %s',
    async (token) => {
      expect((await list(token)).status).toBe(403);
      expect((await changeRole(target.id, { role: 'ADMIN' }, token)).status).toBe(403);
      expect(query).not.toHaveBeenCalled();
    },
  );

  it('trả về danh sách phân trang cho admin', async () => {
    query.mockResolvedValue({ rows: [{ data: [target], total: 11 }] });
    const response = await list('admin');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      data: [target],
      meta: { page: 2, pageSize: 10, total: 11 },
    });
  });

  it('cho phép cập nhật người dùng khác và ghi audit đúng quá trình chuyển đổi vai trò', async () => {
    const updated = { ...target, role: 'CAREGIVER' };
    query
      .mockResolvedValueOnce({ rows: [actor, target] })
      .mockResolvedValueOnce({ rows: [updated] });
    const response = await changeRole(target.id, { role: 'CAREGIVER' });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(updated);
    expect(query).toHaveBeenLastCalledWith(expect.stringContaining('INSERT INTO audit_logs'), [
      target.id,
      'CAREGIVER',
      actorId,
      'VIEWER',
    ]);
  });

  it('từ chối tự đổi vai trò và các trường không hợp lệ trước khi ghi', async () => {
    expect((await changeRole(actorId, { role: 'VIEWER' })).status).toBe(409);
    expect((await changeRole(target.id, { role: 'ADMIN', isActive: true })).status).toBe(400);
    expect((await changeRole(target.id, { role: 'OWNER' })).status).toBe(400);
    expect(query).not.toHaveBeenCalled();
  });

  it('kiểm tra lại quyền admin đang thực hiện dưới khóa DB và xử lý target không tồn tại', async () => {
    query
      .mockResolvedValueOnce({ rows: [{ ...actor, role: 'VIEWER' }, target] })
      .mockResolvedValueOnce({ rows: [actor] });
    expect((await changeRole(target.id, { role: 'ADMIN' })).status).toBe(403);
    expect((await changeRole(target.id, { role: 'ADMIN' })).status).toBe(404);
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('ngăn household admin chỉnh sửa người dùng ngoài phạm vi hộ gia đình', async () => {
    query.mockResolvedValueOnce({
      rows: [{ ...actor, email: 'household@example.org' }, target],
    });
    expect((await changeRole(target.id, { role: 'ADMIN' })).status).toBe(404);
    expect(query).toHaveBeenCalledTimes(1);
  });
});

describe('CognitoTokenService identity adapter', () => {
  const verify = jest.fn();
  const query = jest.fn();
  const adapter = new CognitoTokenService(
    { verifyAccessToken: verify } as unknown as CognitoVerifierService,
    { query } as unknown as DatabaseService,
  );

  beforeEach(() => {
    verify.mockReset();
    query.mockReset();
  });

  it('sử dụng issuer/sub đã xác minh và trả về ID cùng vai trò từ database', async () => {
    verify.mockResolvedValue({
      iss: 'trusted-issuer',
      sub: 'cognito-sub',
      jti: 'jti',
      'cognito:groups': ['ADMIN'],
    });
    query.mockResolvedValue({
      rows: [{ id: 'application-id', email: 'local@example.org', role: 'VIEWER', is_active: true }],
    });
    await expect(adapter.verifyAccessToken('token')).resolves.toMatchObject({
      sub: 'application-id',
      role: 'VIEWER',
    });
    expect(query).toHaveBeenCalledWith(expect.any(String), ['trusted-issuer', 'cognito-sub']);
  });

  it('dùng token id rỗng khi Cognito bỏ qua trường jti tùy chọn', async () => {
    verify.mockResolvedValue({ iss: 'trusted-issuer', sub: 'cognito-sub' });
    query.mockResolvedValue({
      rows: [{ id: 'application-id', email: 'local@example.org', role: 'VIEWER', is_active: true }],
    });

    await expect(adapter.verifyAccessToken('token')).resolves.toMatchObject({
      jti: '',
      tokenType: 'access',
    });
  });

  it('cấm cấp phát hoặc xác minh refresh token cục bộ trong CognitoTokenService', () => {
    expect(() => adapter.issueTokenPair()).toThrow(ConflictException);
    expect(() => adapter.verifyRefreshToken()).toThrow(ConflictException);
    expect(verify).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });

  it.each([{ rows: [] }, { rows: [{ id: 'disabled', is_active: false }] }])(
    'từ chối người dùng ứng dụng không tồn tại hoặc đã bị vô hiệu hóa: %j',
    async ({ rows }) => {
      verify.mockResolvedValue({ iss: 'trusted-issuer', sub: 'cognito-sub' });
      query.mockResolvedValue({ rows });
      await expect(adapter.verifyAccessToken('token')).rejects.toBeInstanceOf(ForbiddenException);
    },
  );

  it('không truy vấn người dùng hay fallback khi xác minh chữ ký thất bại', async () => {
    verify.mockRejectedValue(new UnauthorizedException());
    await expect(adapter.verifyAccessToken('local-or-invalid')).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(query).not.toHaveBeenCalled();
  });
});
