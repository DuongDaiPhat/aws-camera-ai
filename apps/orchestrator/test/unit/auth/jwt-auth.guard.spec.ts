import { ForbiddenException, UnauthorizedException, type ExecutionContext } from '@nestjs/common';
import type { Reflector } from '@nestjs/core';
import { JwtAuthGuard, type AuthenticatedRequest } from '../../../src/auth/jwt-auth.guard';
import type { TokenClaims, TokenService } from '../../../src/auth/auth.types';

const CLAIMS: TokenClaims = {
  sub: '11111111-1111-4111-8111-111111111111',
  email: 'admin@camerai.local',
  role: 'ADMIN',
  tokenType: 'access',
  jti: '22222222-2222-4222-8222-222222222222',
};

function createContext(request: AuthenticatedRequest): ExecutionContext {
  return {
    getClass: () => class TestController {},
    getHandler: () => () => undefined,
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;
}

function createReflector(isPublic: boolean): Reflector {
  return {
    getAllAndOverride: () => isPublic,
  } as unknown as Reflector;
}

function createTokenService(): TokenService {
  return {
    issueTokenPair: (): never => {
      throw new Error('Không dùng trong test này');
    },
    verifyAccessToken: (token: string): TokenClaims => {
      if (token !== 'valid-access') throw new Error('invalid token');
      return CLAIMS;
    },
    verifyRefreshToken: (): never => {
      throw new Error('Không dùng trong test này');
    },
  };
}

describe('JwtAuthGuard', () => {
  it('cho phép route public không cần token', async () => {
    const guard = new JwtAuthGuard(createReflector(true), createTokenService());
    const request = { headers: {} } as AuthenticatedRequest;

    await expect(guard.canActivate(createContext(request))).resolves.toBe(true);
  });

  it('từ chối route được bảo vệ khi thiếu access token', async () => {
    const guard = new JwtAuthGuard(createReflector(false), createTokenService());
    const request = { headers: {} } as AuthenticatedRequest;

    try {
      await guard.canActivate(createContext(request));
      throw new Error('Lẽ ra guard phải từ chối yêu cầu');
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(UnauthorizedException);
      expect((error as UnauthorizedException).getResponse()).toMatchObject({
        error: { code: 'UNAUTHORIZED', message: 'Bạn cần đăng nhập để tiếp tục.' },
      });
    }
  });

  it('xác thực bearer token và gắn người dùng vào request', async () => {
    const guard = new JwtAuthGuard(createReflector(false), createTokenService());
    const request = {
      headers: { authorization: 'Bearer  valid-access  ' },
    } as AuthenticatedRequest;

    await expect(guard.canActivate(createContext(request))).resolves.toBe(true);
    expect(request.auth).toEqual(CLAIMS);
  });

  it.each(['Basic valid-access', 'Bearer   '])(
    'từ chối authorization header sai định dạng %j',
    async (authorization) => {
      const tokens = createTokenService();
      const verify = jest.spyOn(tokens, 'verifyAccessToken');
      const guard = new JwtAuthGuard(createReflector(false), tokens);
      const request = { headers: { authorization } } as AuthenticatedRequest;

      await expect(guard.canActivate(createContext(request))).rejects.toMatchObject({
        status: 401,
        response: { error: { code: 'UNAUTHORIZED' } },
      });
      expect(verify).not.toHaveBeenCalled();
      expect(request.auth).toBeUndefined();
    },
  );

  it.each([
    {
      description: 'JWT đã hết hạn',
      error: Object.assign(new Error('expires'), { name: 'TokenExpiredError' }),
      code: 'TOKEN_EXPIRED',
    },
    {
      description: 'JWT không hợp lệ',
      error: new Error('signature check failed'),
      code: 'INVALID_TOKEN',
    },
    { description: 'lỗi từ provider', error: 'untyped failure', code: 'INVALID_TOKEN' },
  ])('ánh xạ $description sang $code mà không xác thực người gọi', async ({ error, code }) => {
    const tokens = createTokenService();
    jest.spyOn(tokens, 'verifyAccessToken').mockRejectedValueOnce(error);
    const guard = new JwtAuthGuard(createReflector(false), tokens);
    const request = { headers: { authorization: 'Bearer token' } } as AuthenticatedRequest;

    await expect(guard.canActivate(createContext(request))).rejects.toMatchObject({
      status: 401,
      response: { error: { code } },
    });
    expect(request.auth).toBeUndefined();
  });

  it('giữ nguyên quyết định của provider từ chối người dùng chưa được cấp phát (unprovisioned)', async () => {
    const tokens = createTokenService();
    const error = new ForbiddenException({ error: { code: 'USER_NOT_PROVISIONED' } });
    jest.spyOn(tokens, 'verifyAccessToken').mockRejectedValueOnce(error);
    const guard = new JwtAuthGuard(createReflector(false), tokens);
    const request = { headers: { authorization: 'Bearer token' } } as AuthenticatedRequest;

    await expect(guard.canActivate(createContext(request))).rejects.toBe(error);
    expect(request.auth).toBeUndefined();
  });
});
