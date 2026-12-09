import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  UnauthorizedException,
  type ExecutionContext,
} from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import type { TokenClaims } from '../../../src/auth/auth.types';
import type { AuthenticatedRequest } from '../../../src/auth/jwt-auth.guard';
import { CheckResourceAccess, ResourceAccessGuard } from '../../../src/auth/resource-access.guard';
import { Roles } from '../../../src/auth/roles.decorator';
import { RolesGuard } from '../../../src/auth/roles.guard';
import { SystemAdminOnly } from '../../../src/auth/system-admin';
import type { DatabaseService } from '../../../src/database/database.service';

const RESOURCE_ID = '11111111-1111-4111-8111-111111111111';
const HOUSEHOLD_ADMIN: TokenClaims = {
  sub: '22222222-2222-4222-8222-222222222222',
  email: 'household-admin@example.test',
  role: 'ADMIN',
  tokenType: 'access',
  jti: 'test-access-token-id',
};
const SYSTEM_ADMIN = { ...HOUSEHOLD_ADMIN, email: 'ADMIN@CAMERAI.LOCAL' };

@CheckResourceAccess('cameraId')
class CameraRoute {}

@CheckResourceAccess('eventId')
class EventRoute {}

@CheckResourceAccess('zoneId')
class ZoneRoute {}

@Roles('ADMIN')
class HouseholdAdminRoute {}

@SystemAdminOnly()
@Roles('ADMIN')
class SystemAdminRoute {}

class OpenRoute {}

function context(
  route: typeof OpenRoute,
  request: Pick<AuthenticatedRequest, 'auth' | 'params' | 'method' | 'url'>,
): ExecutionContext {
  return {
    getClass: () => route,
    getHandler: () => () => undefined,
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;
}

describe('ResourceAccessGuard', () => {
  const query = jest.fn();
  let guard: ResourceAccessGuard;

  beforeEach(() => {
    query.mockReset();
    guard = new ResourceAccessGuard(new Reflector(), { query } as unknown as DatabaseService);
  });

  afterEach(() => jest.restoreAllMocks());

  function cameraRequest(overrides: Partial<AuthenticatedRequest> = {}): ExecutionContext {
    return context(CameraRoute, {
      auth: HOUSEHOLD_ADMIN,
      params: { cameraId: RESOURCE_ID },
      method: 'GET',
      url: `/cameras/${RESOURCE_ID}`,
      ...overrides,
    });
  }

  it('UT-ORCH-AUTH-003 từ chối truy cập camera thuộc hộ gia đình khác ngay cả với household admin', async () => {
    query.mockResolvedValue({ rows: [{ allowed: false }] });

    await expect(guard.canActivate(cameraRequest())).rejects.toBeInstanceOf(ForbiddenException);
    expect(query).toHaveBeenCalledWith(expect.stringContaining('can_access_camera($2, c.id)'), [
      RESOURCE_ID,
      HOUSEHOLD_ADMIN.sub,
    ]);
  });

  it.each([
    { route: EventRoute, key: 'eventId', scope: 'shares_camera_household($2,' },
    { route: ZoneRoute, key: 'zoneId', scope: 'can_access_camera($2, c.id)' },
  ])(
    'gắn danh tính người gọi khi kiểm tra quyền truy cập theo $key',
    async ({ route, key, scope }) => {
      query.mockResolvedValue({ rows: [{ allowed: true }] });

      await expect(
        guard.canActivate(
          context(route, {
            auth: HOUSEHOLD_ADMIN,
            params: { [key]: RESOURCE_ID },
            method: 'GET',
            url: `/${key}/${RESOURCE_ID}`,
          }),
        ),
      ).resolves.toBe(true);
      expect(query).toHaveBeenCalledWith(expect.stringContaining(scope), [
        RESOURCE_ID,
        HOUSEHOLD_ADMIN.sub,
      ]);
    },
  );

  it('trả về HTTP 404 cho mã định danh hợp lệ nhưng không tồn tại', async () => {
    query.mockResolvedValue({ rows: [] });
    await expect(guard.canActivate(cameraRequest())).rejects.toBeInstanceOf(NotFoundException);
  });

  it('không truy vấn database khi thiếu tác nhân đã xác thực hoặc resource id không hợp lệ', async () => {
    await expect(guard.canActivate(cameraRequest({ auth: undefined }))).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    await expect(
      guard.canActivate(cameraRequest({ params: { cameraId: 'invalid' } })),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(query).not.toHaveBeenCalled();
  });

  it('cho phép các route collection và yêu cầu tài nguyên từ system-admin mà không cần kiểm tra quyền sở hữu', async () => {
    const unscoped = context(OpenRoute, { params: {}, method: 'GET', url: '/unscoped' });
    await expect(guard.canActivate(unscoped)).resolves.toBe(true);
    await expect(guard.canActivate(cameraRequest({ params: {} }))).resolves.toBe(true);
    await expect(guard.canActivate(cameraRequest({ auth: SYSTEM_ADMIN }))).resolves.toBe(true);
    expect(query).not.toHaveBeenCalled();
  });

  it('kiểm tra lại quyền debug-stream ngay lập tức sau khi quyền bị thu hồi', async () => {
    jest.spyOn(Date, 'now').mockReturnValue(1000);
    const request = cameraRequest({ url: `/cameras/${RESOURCE_ID}/debug-stream` });
    query
      .mockResolvedValueOnce({ rows: [{ allowed: true }] })
      .mockResolvedValue({ rows: [{ allowed: false }] });

    await expect(guard.canActivate(request)).resolves.toBe(true);
    await expect(guard.canActivate(request)).rejects.toBeInstanceOf(ForbiddenException);
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('cho phép truy cập debug-stream trở lại sau khi quyền được khôi phục', async () => {
    const request = cameraRequest({ url: `/cameras/${RESOURCE_ID}/debug-stream` });
    query
      .mockResolvedValueOnce({ rows: [{ allowed: true }] })
      .mockResolvedValueOnce({ rows: [{ allowed: false }] })
      .mockResolvedValueOnce({ rows: [{ allowed: true }] });
    await expect(guard.canActivate(request)).resolves.toBe(true);
    await expect(guard.canActivate(request)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(guard.canActivate(request)).resolves.toBe(true);
  });

  it('chặn truy cập (fail closed) khi lỗi database xảy ra sau một yêu cầu debug-stream đã được phép trước đó', async () => {
    const request = cameraRequest({ url: `/cameras/${RESOURCE_ID}/debug-stream` });
    query
      .mockResolvedValueOnce({ rows: [{ allowed: true }] })
      .mockRejectedValueOnce(new Error('database unavailable'));
    await expect(guard.canActivate(request)).resolves.toBe(true);
    await expect(guard.canActivate(request)).rejects.toThrow('database unavailable');
  });
});

describe('RolesGuard', () => {
  const guard = new RolesGuard(new Reflector());
  const request = (
    auth?: TokenClaims,
  ): Pick<AuthenticatedRequest, 'auth' | 'params' | 'method' | 'url'> => ({
    auth,
    params: {},
    method: 'GET',
    url: '/test',
  });

  it('cho phép route không giới hạn vai trò ngay cả khi không có auth claims', () => {
    expect(guard.canActivate(context(OpenRoute, request()))).toBe(true);
  });

  it('cho phép ADMIN trên route admin chung và từ chối khi thiếu vai trò hoặc vai trò VIEWER', () => {
    expect(guard.canActivate(context(HouseholdAdminRoute, request(HOUSEHOLD_ADMIN)))).toBe(true);
    expect(() => guard.canActivate(context(HouseholdAdminRoute, request()))).toThrow(
      ForbiddenException,
    );
    expect(() =>
      guard.canActivate(
        context(HouseholdAdminRoute, request({ ...HOUSEHOLD_ADMIN, role: 'VIEWER' })),
      ),
    ).toThrow(ForbiddenException);
  });

  it('dành riêng các route system-admin cho email dành riêng với vai trò ADMIN', () => {
    expect(guard.canActivate(context(SystemAdminRoute, request(SYSTEM_ADMIN)))).toBe(true);
    expect(() => guard.canActivate(context(SystemAdminRoute, request(HOUSEHOLD_ADMIN)))).toThrow(
      ForbiddenException,
    );
    expect(() =>
      guard.canActivate(context(SystemAdminRoute, request({ ...SYSTEM_ADMIN, role: 'CAREGIVER' }))),
    ).toThrow(ForbiddenException);
  });

  it('cho phép các email ADMIN được chỉ định từ biến SYSTEM_ADMIN_EMAILS của ConfigService', () => {
    const mockConfig = {
      get: jest.fn((key: string) =>
        key === 'SYSTEM_ADMIN_EMAILS'
          ? 'ops-lead@example.test, STAGING-ADMIN@EXAMPLE.TEST '
          : undefined,
      ),
    } as unknown as ConfigService;
    const configuredGuard = new RolesGuard(new Reflector(), mockConfig);

    expect(
      configuredGuard.canActivate(
        context(
          SystemAdminRoute,
          request({ ...HOUSEHOLD_ADMIN, email: 'staging-admin@example.test' }),
        ),
      ),
    ).toBe(true);
    expect(() =>
      configuredGuard.canActivate(context(SystemAdminRoute, request(HOUSEHOLD_ADMIN))),
    ).toThrow(ForbiddenException);
  });
});
