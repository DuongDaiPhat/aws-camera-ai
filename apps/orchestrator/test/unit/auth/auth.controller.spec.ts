import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { UnauthorizedException } from '@nestjs/common';
import type { Request, Response } from 'express';
import { AuthController } from '../../../src/auth/auth.controller';
import { AuthService } from '../../../src/auth/auth.service';
import { CognitoPasswordAuthService } from '../../../src/auth/cognito-password-auth.service';
import { JWT_CONFIG } from '../../../src/auth/auth.types';
import { AUTH_SETTINGS } from '../../../src/auth/auth.config';
import type { AuthenticatedRequest } from '../../../src/auth/jwt-auth.guard';

describe('AuthController', () => {
  let controller: AuthController;
  let authService: jest.Mocked<AuthService>;
  let cognitoAuthService: { initiateAuth: jest.Mock };

  const mockResponse = (): Response => {
    const res: Record<string, jest.Mock> = {};
    res.cookie = jest.fn().mockReturnValue(res);
    res.clearCookie = jest.fn().mockReturnValue(res);
    return res as unknown as Response;
  };

  beforeEach(async () => {
    const mockAuthService = {
      login: jest.fn(),
      refresh: jest.fn(),
      logout: jest.fn(),
      getCurrentUser: jest.fn(),
    };

    const mockCognitoPasswordAuthService = {
      initiateAuth: jest.fn(),
    };

    const mockConfigService = {
      get: jest.fn().mockReturnValue('production'),
    };

    const mockJwtConfig = {
      secret: 'supersecretstringmustbe32charslong!!',
      accessTtlSeconds: 900,
      refreshTtlSeconds: 604800,
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [AuthController],
      providers: [
        { provide: AuthService, useValue: mockAuthService },
        { provide: CognitoPasswordAuthService, useValue: mockCognitoPasswordAuthService },
        { provide: ConfigService, useValue: mockConfigService },
        { provide: JWT_CONFIG, useValue: mockJwtConfig },
        { provide: AUTH_SETTINGS, useValue: { provider: 'jwt' } },
      ],
    }).compile();

    controller = module.get<AuthController>(AuthController);
    authService = module.get(AuthService);
    cognitoAuthService = module.get(CognitoPasswordAuthService);
  });

  it('login trả về kết quả và đặt refresh cookie', async () => {
    const authResult = {
      accessToken: 'access.jwt',
      refreshToken: 'refresh.jwt',
      expiresIn: 900,
      tokenType: 'Bearer',
      user: {
        id: 'u-1',
        email: 'test@example.com',
        fullName: 'Test User',
        role: 'ADMIN' as const,
        isActive: true,
        lastLoginAt: null,
        createdAt: new Date().toISOString(),
      },
    };
    authService.login.mockResolvedValueOnce(authResult);

    const res = mockResponse();
    const req = {
      get: jest.fn().mockReturnValue('Jest'),
      ip: '127.0.0.1',
    } as unknown as import('express').Request;

    const result = await controller.login(
      { email: 'test@example.com', password: 'password123' },
      req,
      res,
    );

    expect(result).toBe(authResult);
    expect(res.cookie).toHaveBeenCalledWith('camerai_refresh', authResult.refreshToken, {
      httpOnly: true,
      secure: true,
      sameSite: 'lax',
      path: '/api/v1/auth',
      maxAge: 604_800_000,
    });
  });

  it('refresh gọi authService.refresh và đặt cookie mới', async () => {
    const authResult = {
      accessToken: 'access.jwt.2',
      refreshToken: 'refresh.jwt.2',
      expiresIn: 900,
      tokenType: 'Bearer',
      user: {
        id: 'u-1',
        email: 'test@example.com',
        fullName: 'Test User',
        role: 'ADMIN' as const,
        isActive: true,
        lastLoginAt: null,
        createdAt: new Date().toISOString(),
      },
    };
    authService.refresh.mockResolvedValueOnce(authResult);

    const res = mockResponse();
    const req = {
      cookies: { camerai_refresh: 'old-refresh' },
    } as unknown as import('express').Request;

    const result = await controller.refresh({}, req, res);
    expect(result).toBe(authResult);
    expect(authService.refresh).toHaveBeenCalledWith('old-refresh');
    expect(res.cookie).toHaveBeenCalled();
  });

  it.each([
    {
      description: 'token trong body ưu tiên hơn cookie',
      body: { refreshToken: 'body' },
      req: { cookies: { camerai_refresh: 'cookie' } },
      token: 'body',
    },
    { description: 'trường hợp thiếu cookie', body: {}, req: {}, token: '' },
    {
      description: 'cookie không phải kiểu chuỗi',
      body: {},
      req: { cookies: { camerai_refresh: 123 } },
      token: '',
    },
  ])(
    'truyền $description vào refresh và không bao giờ đặt cookie khi bị từ chối',
    async ({ body, req, token }) => {
      const res = mockResponse();
      authService.refresh.mockRejectedValueOnce(new UnauthorizedException());

      await expect(controller.refresh(body, req as unknown as Request, res)).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
      expect(authService.refresh).toHaveBeenCalledWith(token);
      expect(res.cookie).not.toHaveBeenCalled();
    },
  );

  it('logout xóa refresh cookie', async () => {
    const res = mockResponse();
    const req = {
      cookies: { camerai_refresh: 'token-to-revoke' },
    } as unknown as import('express').Request;

    await controller.logout(req, res);
    expect(authService.logout).toHaveBeenCalledWith('token-to-revoke');
    expect(res.clearCookie).toHaveBeenCalled();
  });

  it('xóa refresh cookie mà không thu hồi token khi không có cookie', async () => {
    const res = mockResponse();

    await controller.logout({} as Request, res);
    expect(authService.logout).not.toHaveBeenCalled();
    expect(res.clearCookie).toHaveBeenCalledWith('camerai_refresh', { path: '/api/v1/auth' });
  });

  it('xóa cookie cũ trong chế độ Cognito mà không cố thu hồi token cục bộ', async () => {
    const cognitoController = new AuthController(
      authService,
      cognitoAuthService as unknown as CognitoPasswordAuthService,
      new ConfigService(),
      null,
      {
        provider: 'cognito',
        cognito: {
          userPoolId: 'ap-southeast-1_TestPool',
          authority: 'https://cognito-idp.ap-southeast-1.amazonaws.com/ap-southeast-1_TestPool',
          clientId: 'test-client',
          domain: 'https://cognito.example.test',
          scope: 'openid email profile',
        },
      },
    );
    const res = mockResponse();

    await cognitoController.logout(
      { cookies: { camerai_refresh: 'old-local-token' } } as unknown as Request,
      res,
    );
    expect(authService.logout).not.toHaveBeenCalled();
    expect(res.clearCookie).toHaveBeenCalledWith('camerai_refresh', { path: '/api/v1/auth' });
  });

  it('giữ nguyên ngữ cảnh audit đăng nhập null và không đặt cookie khi gặp lỗi xác thực', async () => {
    const res = mockResponse();
    const credentials = { email: 'member@example.test', password: 'test-password' };
    authService.login.mockRejectedValueOnce(new UnauthorizedException());
    const req = { get: jest.fn().mockReturnValue(undefined) } as unknown as Request;

    await expect(controller.login(credentials, req, res)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(authService.login).toHaveBeenCalledWith(credentials, {
      ipAddress: null,
      userAgent: null,
    });
    expect(res.cookie).not.toHaveBeenCalled();
  });

  it('getCurrentUser trả về thông tin người dùng hiện tại', async () => {
    const mockUser = {
      id: 'u-1',
      email: 'test@example.com',
      fullName: 'Test User',
      role: 'ADMIN' as const,
      isActive: true,
      lastLoginAt: null,
      createdAt: new Date().toISOString(),
    };
    authService.getCurrentUser.mockResolvedValueOnce(mockUser);

    const req = {
      auth: { email: 'test@example.com' },
    } as unknown as import('../../../src/auth/jwt-auth.guard').AuthenticatedRequest;

    const result = await controller.getCurrentUser(req);
    expect(result).toBe(mockUser);
    expect(authService.getCurrentUser).toHaveBeenCalledWith('test@example.com');
  });

  it('không suy diễn email đã xác thực khi request không có claims', async () => {
    authService.getCurrentUser.mockRejectedValueOnce(new UnauthorizedException());
    await expect(controller.getCurrentUser({} as AuthenticatedRequest)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(authService.getCurrentUser).toHaveBeenCalledWith('');
  });

  it('cognitoToken gọi cognitoPasswordAuthService.initiateAuth', async () => {
    const mockTokens = {
      access_token: 'acc-token',
      id_token: 'id-token',
      refresh_token: 'ref-token',
      expires_in: 3600,
      token_type: 'Bearer',
    };
    cognitoAuthService.initiateAuth.mockResolvedValueOnce(mockTokens);

    const result = await controller.cognitoToken({
      username: 'admin@camerai.local',
      password: 'Password123!',
      clientId: 'test-client-id',
    });

    expect(result).toBe(mockTokens);
    expect(cognitoAuthService.initiateAuth).toHaveBeenCalledWith(
      'admin@camerai.local',
      'Password123!',
      'test-client-id',
    );
  });
});
