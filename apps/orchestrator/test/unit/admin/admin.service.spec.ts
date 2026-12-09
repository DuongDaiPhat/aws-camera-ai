import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  UnauthorizedException,
  ValidationPipe,
  type ExecutionContext,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { AdminController } from '../../../src/admin/admin.controller';
import {
  GetServicesQueryDto,
  ListAuditLogsQueryDto,
  UpdateHouseholdQuotaDto,
  UpdateResourceLimitsDto,
  UpdateSystemSettingsDto,
  UpdateUserStatusDto,
} from '../../../src/admin/admin.dto';
import type { AdminRepository } from '../../../src/admin/admin.repository';
import { AdminService } from '../../../src/admin/admin.service';
import type { TokenClaims } from '../../../src/auth/auth.types';
import type { AuthenticatedRequest } from '../../../src/auth/jwt-auth.guard';
import { RolesGuard } from '../../../src/auth/roles.guard';
import type { SmokeCheckResult, SmokeService } from '../../../src/health/smoke.service';

const actor: TokenClaims = {
  sub: '11111111-1111-4111-8111-11111111111a',
  email: 'admin@example.test',
  role: 'ADMIN',
  tokenType: 'access',
  jti: 'access-1',
};
const target = '22222222-2222-4222-8222-222222222222';
const request = { auth: actor } as AuthenticatedRequest;
const settings = {
  defaultMaxCameras: 8,
  defaultStorageQuotaGb: 100,
  allowedRetentionDays: [7, 30],
  defaultRetentionDays: 30,
  sessionTimeoutMinutes: 40,
  requireMfaForAdmin: true,
  allowSelfSignup: false,
  maxLoginAttempts: 3,
  aiConfidenceFloor: 0.7,
  maxUploadMb: 20,
  updatedAt: '2026-01-01T00:00:00.000Z',
};
const household = {
  ownerId: target,
  ownerFullName: 'Owner',
  ownerEmail: 'owner@example.test',
  servicePlan: 'STANDARD',
  cameraCount: 2,
  maxCameras: 4,
  storageUsedBytes: 2048,
  storageQuotaGb: 50,
  retentionDays: 14,
};
const diagnostics = {
  frigateSync: { pending: 1, synced: 2, failed: 3 },
  notificationChannels: [],
  incidents: { total: 0, page: 2, pageSize: 6, items: [] },
};

function setup(config: Record<string, string> = {}) {
  const repo = {
    getOverviewCounts: jest.fn().mockResolvedValue({ householdCount: 1 }),
    getOverviewTrends: jest.fn().mockResolvedValue([{ date: '2026-01-01' }]),
    listHouseholds: jest.fn().mockResolvedValue([
      { ...household, ownerRole: 'CAREGIVER', extra: 'private' },
      { ...household, ownerId: actor.sub, ownerRole: 'ADMIN' },
    ]),
    updateUserActiveStatus: jest.fn(),
    updateHouseholdQuota: jest.fn(),
    getServiceDiagnostics: jest.fn().mockResolvedValue(diagnostics),
    getSystemSettings: jest.fn().mockResolvedValue(settings),
    updateResourceLimits: jest.fn().mockResolvedValue(settings),
    listAuditLogs: jest.fn(),
    listAdminAccounts: jest.fn().mockResolvedValue([{ id: actor.sub }]),
    updateSystemSettings: jest.fn().mockResolvedValue(settings),
  };
  const check = jest.fn();
  const service = new AdminService(
    repo as unknown as AdminRepository,
    { check } as unknown as SmokeService,
    new ConfigService({ AUTH_PROVIDER: 'jwt', ...config }),
  );
  return { service, controller: new AdminController(service), repo, check };
}

function allChecks(value: SmokeCheckResult) {
  return { database: value, storage: value, auth: value, cloudQueue: value };
}

afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});

describe('AdminController và AdminService', () => {
  it('yêu cầu vai trò Admin ở controller và chặn tự khóa tài khoản trước khi ghi xuống repository', async () => {
    const { controller, repo } = setup();
    const guard = new RolesGuard(new Reflector());
    const contextFor = (role: TokenClaims['role']) =>
      ({
        getHandler: () => controller.updateUserStatus,
        getClass: () => AdminController,
        switchToHttp: () => ({ getRequest: () => ({ auth: { ...actor, role } }) }),
      }) as unknown as ExecutionContext;
    expect(guard.canActivate(contextFor('ADMIN'))).toBe(true);
    expect(() => guard.canActivate(contextFor('CAREGIVER'))).toThrow(ForbiddenException);
    expect(() => guard.canActivate(contextFor('VIEWER'))).toThrow(ForbiddenException);

    await expect(
      controller.updateUserStatus(actor.sub.toUpperCase(), { isActive: false }, request),
    ).rejects.toBeInstanceOf(ConflictException);
    await expect(
      controller.updateUserStatus(target, { isActive: false }, {} as AuthenticatedRequest),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(repo.updateUserActiveStatus).not.toHaveBeenCalled();
  });

  it('truyền chính xác ID của admin và target khi cập nhật trạng thái và ánh xạ kết quả từ repository', async () => {
    const { controller, repo } = setup();
    const updated = { id: target, isActive: false, email: 'viewer@example.test' };
    repo.updateUserActiveStatus
      .mockResolvedValueOnce({ status: 'updated', user: updated })
      .mockResolvedValueOnce({ status: 'not_found' })
      .mockResolvedValueOnce({ status: 'actor_forbidden' })
      .mockResolvedValueOnce({ status: 'last_admin' })
      .mockResolvedValueOnce({
        status: 'updated',
        user: { ...updated, id: actor.sub, isActive: true },
      });

    await expect(
      controller.updateUserStatus(target, { isActive: false }, request),
    ).resolves.toEqual(updated);
    await expect(
      controller.updateUserStatus(target, { isActive: true }, request),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      controller.updateUserStatus(target, { isActive: false }, request),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      controller.updateUserStatus(target, { isActive: false }, request),
    ).rejects.toBeInstanceOf(ConflictException);
    await expect(
      controller.updateUserStatus(actor.sub, { isActive: true }, request),
    ).resolves.toMatchObject({
      id: actor.sub,
      isActive: true,
    });
    expect(repo.updateUserActiveStatus.mock.calls).toEqual([
      [actor.sub, target, false],
      [actor.sub, target, true],
      [actor.sub, target, false],
      [actor.sub, target, false],
      [actor.sub, actor.sub, true],
    ]);
  });

  it('yêu cầu danh tính actor khi ghi quota hoặc cài đặt và báo lỗi khi household không tồn tại', async () => {
    const { controller, repo } = setup();
    const anonymous = {} as AuthenticatedRequest;
    await expect(controller.updateHouseholdQuota(target, {}, anonymous)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(() => controller.updateResourceLimits({}, anonymous)).toThrow(UnauthorizedException);
    expect(() => controller.updateSystemSettings({}, anonymous)).toThrow(UnauthorizedException);
    expect(repo.updateHouseholdQuota).not.toHaveBeenCalled();
    expect(repo.updateResourceLimits).not.toHaveBeenCalled();
    expect(repo.updateSystemSettings).not.toHaveBeenCalled();

    repo.updateHouseholdQuota
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ ownerId: target, maxCameras: 4 });
    await expect(controller.updateHouseholdQuota(target, {}, request)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(
      controller.updateHouseholdQuota(target, { maxCameras: 4 }, request),
    ).resolves.toEqual({
      ownerId: target,
      maxCameras: 4,
    });
    expect(repo.updateHouseholdQuota).toHaveBeenLastCalledWith(actor.sub, target, {
      maxCameras: 4,
    });
    await expect(
      controller.updateResourceLimits({ allowedRetentionDays: [7, 30] }, request),
    ).resolves.toEqual(settings);
    await expect(
      controller.updateSystemSettings({ maxLoginAttempts: 3 }, request),
    ).resolves.toEqual(settings);
    expect(repo.updateResourceLimits).toHaveBeenCalledWith(actor.sub, {
      allowedRetentionDays: [7, 30],
    });
    expect(repo.updateSystemSettings).toHaveBeenCalledWith(actor.sub, { maxLoginAttempts: 3 });
  });

  it('kết hợp trạng thái khỏe mạnh của các service trên dashboard cùng dữ liệu đếm và xu hướng', async () => {
    const { controller, check, repo } = setup({ AI_SERVICE_URL: 'http://ai.example.test///' });
    check.mockResolvedValue({ checks: allChecks({ status: 'ok', detail: 'ready' }) });
    const fetch = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 200 }));

    const result = await controller.getOverview();
    expect(result).toMatchObject({
      overallStatus: 'ok',
      counts: { householdCount: 1 },
      trends: [{ date: '2026-01-01' }],
    });
    expect(result.services.map(({ key, status }) => ({ key, status }))).toEqual(
      ['orchestrator', 'database', 'storage', 'auth', 'ai', 'queue'].map((key) => ({
        key,
        status: 'ok',
      })),
    );
    expect(repo.getOverviewTrends).toHaveBeenCalledWith(7);
    expect(check).toHaveBeenCalledWith({ useCache: true });
    expect(fetch).toHaveBeenCalledWith('http://ai.example.test/health', {
      signal: expect.any(AbortSignal),
    });
  });

  it.each([
    { checkResult: { status: 'error', reason: 'down' } as const, detail: 'down' },
    { checkResult: { status: 'error' } as const, detail: '' },
  ])(
    'báo cáo trạng thái sức khỏe dashboard bị suy giảm (degraded) và không để lộ nội dung HTTP body nội bộ từ AI (%j)',
    async ({ checkResult, detail }) => {
      const { controller, check } = setup();
      check.mockResolvedValue({ checks: allChecks(checkResult) });
      jest
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(new Response('private error details', { status: 503 }));

      const result = await controller.getOverview();
      expect(result.overallStatus).toBe('degraded');
      expect(result.services.slice(1).map((item) => item.detail)).toEqual([
        detail,
        detail,
        detail,
        'HTTP 503',
        detail,
      ]);
      expect(JSON.stringify(result)).not.toContain('private error details');
    },
  );

  it('hủy yêu cầu chẩn đoán AI sau 1,5 giây và vẫn giữ kết quả sẵn có của các service khác', async () => {
    jest.useFakeTimers();
    const { controller, check, repo } = setup();
    check.mockResolvedValue({
      checks: allChecks({ status: 'error', reason: 'private provider reason' }),
    });
    let signal: AbortSignal | null | undefined;
    jest.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
      signal = init?.signal;
      return new Promise((_resolve, reject) => {
        signal!.addEventListener('abort', () => reject(new Error('AI timed out')), { once: true });
      });
    });

    const resultPromise = controller.getServicesStatus({ incidentPage: 2, incidentPageSize: 6 });
    await jest.advanceTimersByTimeAsync(1499);
    expect(signal?.aborted).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    expect(signal?.aborted).toBe(true);

    const result = await resultPromise;
    expect(repo.getServiceDiagnostics).toHaveBeenCalledWith(2, 6);
    expect(result).toMatchObject(diagnostics);
    expect(result.connections.map(({ detail }) => detail)).toEqual([
      'Lỗi kết nối cơ sở dữ liệu',
      'Không thể truy cập bucket',
      'Không kết nối được AI Service',
      'Lỗi cấu hình xác thực',
      'Chưa kết nối hàng đợi',
    ]);
    expect(JSON.stringify(result)).not.toContain('private provider reason');
  });

  it('hiển thị nhãn database và storage khỏe mạnh cùng chi tiết của auth và queue', async () => {
    const { controller, check } = setup();
    check.mockResolvedValue({ checks: allChecks({ status: 'ok', detail: 'ready' }) });
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 200 }));

    const result = await controller.getServicesStatus(new GetServicesQueryDto());
    expect(result.connections.map(({ id, status, detail }) => ({ id, status, detail }))).toEqual([
      { id: 'database', status: 'ok', detail: 'Kết nối ổn định' },
      { id: 'storage', status: 'ok', detail: 'Bucket sẵn sàng' },
      { id: 'ai', status: 'ok', detail: 'FastAPI AI Service sẵn sàng' },
      { id: 'auth', status: 'ok', detail: 'ready' },
      { id: 'queue', status: 'ok', detail: 'ready' },
    ]);
  });

  it('loại bỏ tài khoản admin gốc và các trường không thuộc quota khỏi chế độ xem tài nguyên household', async () => {
    const { controller, repo } = setup();
    await expect(controller.listHouseholds()).resolves.toHaveLength(2);
    await expect(controller.getResourcesAndQuotas()).resolves.toEqual({
      defaults: {
        defaultMaxCameras: 8,
        defaultStorageQuotaGb: 100,
        allowedRetentionDays: [7, 30],
        defaultRetentionDays: 30,
      },
      households: [household],
    });
    expect(repo.getSystemSettings).toHaveBeenCalledTimes(1);
  });

  it('ẩn các khóa nhạy cảm trong audit log ở cấp cao nhất, trong object lồng nhau và phần tử mảng mà không làm biến đổi dữ liệu gốc', async () => {
    const { controller, repo } = setup();
    const metadata = {
      password: 'old-value',
      state: null,
      active: true,
      counts: [2, { token: 'array-token-value', label: 'kept' }, [{ secret: 'nested-secret' }]],
      nested: {
        refreshToken: 'token-value',
        secret: 'secret-value',
        credentials: 'credential-value',
        authorization: 'header-value',
        cookie: 'cookie-value',
        reference: 'audit-reference',
      },
    };
    repo.listAuditLogs.mockResolvedValue({
      items: [{ id: 'audit-1', metadata }],
      page: 2,
      pageSize: 4,
      total: 8,
    });
    const filter = { page: 2, pageSize: 4, action: 'USER_ACTIVATED' };
    await expect(controller.listAuditLogs(filter)).resolves.toEqual({
      items: [
        {
          id: 'audit-1',
          metadata: {
            password: '[REDACTED]',
            state: null,
            active: true,
            counts: [2, { token: '[REDACTED]', label: 'kept' }, [{ secret: '[REDACTED]' }]],
            nested: {
              refreshToken: '[REDACTED]',
              secret: '[REDACTED]',
              credentials: '[REDACTED]',
              authorization: '[REDACTED]',
              cookie: '[REDACTED]',
              reference: 'audit-reference',
            },
          },
        },
      ],
      page: 2,
      pageSize: 4,
      total: 8,
    });
    expect(repo.listAuditLogs).toHaveBeenCalledWith(filter);
    expect(metadata.nested.refreshToken).toBe('token-value');
    expect((metadata.counts[1] as { token: string }).token).toBe('array-token-value');
  });

  it('chỉ trả về cờ bật Telegram và các cài đặt công khai cho phần tích hợp', async () => {
    const { controller } = setup({
      TELEGRAM_BOT_TOKEN: 'fixture-bot-value',
      JWT_SECRET: 'fixture-jwt-value',
      STORAGE_PROVIDER: 's3',
      FACE_PROVIDER: 'local',
    });
    await expect(controller.getSystemSettings()).resolves.toEqual({
      integrations: {
        authProvider: 'jwt',
        storageProvider: 's3',
        faceProvider: 'local',
        telegramEnabled: true,
        frigateUrl: 'http://frigate:5000',
      },
      loginPolicy: {
        sessionTimeoutMinutes: 40,
        requireMfaForAdmin: true,
        allowSelfSignup: false,
        maxLoginAttempts: 3,
      },
      technicalLimits: { aiConfidenceFloor: 0.7, maxUploadMb: 20 },
      adminAccounts: [{ id: actor.sub }],
      updatedAt: settings.updatedAt,
    });
  });
});

describe('Kiểm tra hợp lệ request cho Admin', () => {
  const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });

  it('ép kiểu các ngưỡng số của quota và từ chối giá trị ngoài phạm vi hoặc trường không xác định', async () => {
    const body = { type: 'body' as const, metatype: UpdateHouseholdQuotaDto };
    await expect(
      pipe.transform(
        {
          maxCameras: '256',
          storageQuotaGb: '100000',
          retentionDays: '365',
          servicePlan: 'PREMIUM',
        },
        body,
      ),
    ).resolves.toEqual({
      maxCameras: 256,
      storageQuotaGb: 100000,
      retentionDays: 365,
      servicePlan: 'PREMIUM',
    });
    for (const input of [
      { maxCameras: 257 },
      { storageQuotaGb: 0 },
      { retentionDays: 366 },
      { servicePlan: 'INVALID' },
      { ownerId: target },
    ]) {
      await expect(pipe.transform(input, body)).rejects.toBeInstanceOf(BadRequestException);
    }
  });

  it('từ chối thay đổi vai trò và giá trị boolean dạng chuỗi khi admin cập nhật người dùng', async () => {
    const body = { type: 'body' as const, metatype: UpdateUserStatusDto };
    await expect(pipe.transform({ isActive: false }, body)).resolves.toEqual({ isActive: false });
    await expect(pipe.transform({ isActive: false, role: 'ADMIN' }, body)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(pipe.transform({ isActive: 'false' }, body)).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('cắt khoảng trắng chuỗi lọc audit, đồng thời từ chối giá trị không phải chuỗi và số trang ngoài phạm vi', async () => {
    const query = { type: 'query' as const, metatype: ListAuditLogsQueryDto };
    await expect(
      pipe.transform(
        {
          page: '2',
          pageSize: '100',
          action: ' USER_ACTIVATED ',
          entityType: ' user ',
          search: ' Alice ',
        },
        query,
      ),
    ).resolves.toEqual({
      page: 2,
      pageSize: 100,
      action: 'USER_ACTIVATED',
      entityType: 'user',
      search: 'Alice',
    });
    await expect(
      pipe.transform({ action: 1, entityType: 1, search: 1 }, query),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(pipe.transform({ page: 0, pageSize: 101 }, query)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(
      pipe.transform(
        { incidentPageSize: 101 },
        {
          type: 'query',
          metatype: GetServicesQueryDto,
        },
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      pipe.transform(
        { incidentPage: '3', incidentPageSize: '100' },
        { type: 'query', metatype: GetServicesQueryDto },
      ),
    ).resolves.toEqual({ incidentPage: 3, incidentPageSize: 100 });
  });

  it('giữ nguyên cài đặt giá trị false và kiểm soát giới hạn số cũng như mảng', async () => {
    const system = { type: 'body' as const, metatype: UpdateSystemSettingsDto };
    await expect(
      pipe.transform(
        {
          sessionTimeoutMinutes: '5',
          requireMfaForAdmin: false,
          allowSelfSignup: false,
          maxLoginAttempts: '20',
          aiConfidenceFloor: '0.99',
          maxUploadMb: '100',
        },
        system,
      ),
    ).resolves.toEqual({
      sessionTimeoutMinutes: 5,
      requireMfaForAdmin: false,
      allowSelfSignup: false,
      maxLoginAttempts: 20,
      aiConfidenceFloor: 0.99,
      maxUploadMb: 100,
    });
    await expect(
      pipe.transform({ sessionTimeoutMinutes: 4, aiConfidenceFloor: 1 }, system),
    ).rejects.toBeInstanceOf(BadRequestException);
    const limits = { type: 'body' as const, metatype: UpdateResourceLimitsDto };
    await expect(
      pipe.transform(
        {
          defaultMaxCameras: '256',
          defaultStorageQuotaGb: '100000',
          defaultRetentionDays: '365',
          allowedRetentionDays: ['1', '365'],
        },
        limits,
      ),
    ).resolves.toEqual({
      defaultMaxCameras: 256,
      defaultStorageQuotaGb: 100000,
      defaultRetentionDays: 365,
      allowedRetentionDays: [1, 365],
    });
    for (const allowedRetentionDays of [[], Array<number>(13).fill(1), [0], [366]]) {
      await expect(pipe.transform({ allowedRetentionDays }, limits)).rejects.toBeInstanceOf(
        BadRequestException,
      );
    }
  });
});
