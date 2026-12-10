import type { PoolClient } from 'pg';
import { AdminRepository } from '../../../src/admin/admin.repository';
import type { DatabaseService } from '../../../src/database/database.service';

const adminId = 'admin-actor';
const ownerId = 'household-owner';
const createdAt = new Date('2026-01-02T03:04:05Z');
const settingsRow = {
  default_max_cameras: 12,
  default_storage_quota_gb: 150,
  allowed_retention_days: [7, 14, 30],
  default_retention_days: 14,
  session_timeout_minutes: 45,
  require_mfa_for_admin: true,
  allow_self_signup: false,
  max_login_attempts: 4,
  ai_confidence_floor: '0.71',
  max_upload_mb: 20,
  updated_at: createdAt,
};

function setup() {
  const query = jest.fn().mockResolvedValue({ rows: [] });
  const write = jest.fn().mockResolvedValue({ rows: [] });
  const client = { query: write } as unknown as PoolClient;
  const transaction = jest.fn((work: (client: PoolClient) => Promise<unknown>) => work(client));
  const repo = new AdminRepository({ query, transaction } as unknown as DatabaseService);
  return { repo, query, write, transaction };
}

describe('AdminRepository', () => {
  it('ánh xạ các bộ đếm cơ sở dữ liệu sang chỉ số dashboard dạng số và dùng 0 cho các tổng hợp rỗng', async () => {
    const { repo, query } = setup();
    query
      .mockResolvedValueOnce({
        rows: [
          {
            household_count: 3,
            total_accounts: 7,
            active_accounts: 5,
            inactive_accounts: 2,
            admin_accounts: 1,
          },
        ],
      })
      .mockResolvedValueOnce({
        rows: [
          {
            total_cameras: 11,
            enabled_cameras: 9,
            disabled_cameras: 2,
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [{ used_bytes: '2048', allocated_gb: '100' }] })
      .mockResolvedValueOnce({
        rows: [{ recording_errors: 1, ai_errors: 3, notification_errors: 2 }],
      });

    const counts = {
      householdCount: 3,
      totalAccounts: 7,
      activeAccounts: 5,
      inactiveAccounts: 2,
      adminAccounts: 1,
      totalCameras: 11,
      enabledCameras: 9,
      disabledCameras: 2,
      storageUsedBytes: 2048,
      allocatedStorageQuotaGb: 100,
      recordingErrors24h: 1,
      aiErrors24h: 3,
      notificationErrors24h: 2,
    };
    await expect(repo.getOverviewCounts()).resolves.toEqual(counts + 100);
    await expect(repo.getOverviewCounts()).resolves.toEqual(
      Object.fromEntries(Object.keys(counts).map((key) => [key, 0])),
    );
  });

  it('tính tỷ lệ gửi thông báo 7 ngày và tùy chỉnh cho dashboard, trả về 100% vào ngày không có lượt gửi', async () => {
    const { repo, query } = setup();
    query.mockResolvedValueOnce({
      rows: [
        {
          day: createdAt,
          storage_added_bytes: '500',
          errors_count: 1,
          notification_total: 3,
          notification_sent: 2,
        },
        {
          day: new Date('2026-01-03T00:00:00Z'),
          storage_added_bytes: null,
          errors_count: 0,
          notification_total: 0,
          notification_sent: 0,
        },
      ],
    });
    await expect(repo.getOverviewTrends()).resolves.toEqual([
      {
        date: '2026-01-02',
        storageAddedBytes: 500,
        errorsCount: 1,
        notificationTotal: 3,
        notificationSuccessRate: 67,
      },
      {
        date: '2026-01-03',
        storageAddedBytes: 0,
        errorsCount: 0,
        notificationTotal: 0,
        notificationSuccessRate: 100,
      },
    ]);
    await repo.getOverviewTrends(2);
    expect(query).toHaveBeenNthCalledWith(1, expect.stringContaining('Asia/Ho_Chi_Minh'), [7]);
    expect(query).toHaveBeenNthCalledWith(2, expect.stringContaining('Asia/Ho_Chi_Minh'), [2]);
  });

  it('dùng giá trị mặc định của hệ thống cho household cũ và giữ nguyên quota được cấu hình tường minh', async () => {
    const { repo, query } = setup();
    const legacy = {
      owner_id: ownerId,
      owner_email: 'owner@example.test',
      owner_full_name: 'Owner',
      owner_role: 'CAREGIVER',
      owner_active: true,
      member_count: 4,
      camera_count: 3,
      enabled_camera_count: 2,
      storage_used_bytes: null,
      max_cameras: null,
      storage_quota_gb: null,
      retention_days: null,
      service_plan: null,
      created_at: createdAt,
    };
    query.mockResolvedValueOnce({ rows: [settingsRow] }).mockResolvedValueOnce({
      rows: [
        legacy,
        {
          ...legacy,
          owner_id: 'explicit-owner',
          storage_used_bytes: '2001',
          max_cameras: 10,
          storage_quota_gb: 120,
          retention_days: 7,
          service_plan: 'BASIC',
        },
      ],
    });

    const data = await repo.listHouseholds();
    expect(data[0]).toEqual({
      ownerId,
      ownerEmail: 'owner@example.test',
      ownerFullName: 'Owner',
      ownerRole: 'CAREGIVER',
      ownerActive: true,
      memberCount: 4,
      cameraCount: 3,
      enabledCameraCount: 2,
      storageUsedBytes: 0,
      maxCameras: 12,
      storageQuotaGb: 150,
      retentionDays: 14,
      servicePlan: 'STANDARD',
      createdAt: createdAt.toISOString(),
    });
    expect(data[1]).toMatchObject({
      ownerId: 'explicit-owner',
      storageUsedBytes: 2001,
      maxCameras: 10,
      storageQuotaGb: 120,
      retentionDays: 7,
      servicePlan: 'BASIC',
    });
  });

  it.each([
    { isActive: false, action: 'USER_SUSPENDED' },
    { isActive: true, action: 'USER_ACTIVATED' },
  ])(
    'khóa actor và các admin, ghi $action cho tài khoản được chọn trong một transaction',
    async ({ isActive, action }) => {
      const { repo, write, transaction } = setup();
      const target = {
        id: 'viewer',
        email: 'viewer@example.test',
        role: 'VIEWER',
        is_active: !isActive,
      };
      const actorRow = {
        id: adminId,
        email: 'admin@example.test',
        role: 'ADMIN',
        is_active: true,
      };
      write
        .mockResolvedValueOnce({ rows: [actorRow, target] })
        .mockResolvedValueOnce({ rows: [{ ...target, is_active: isActive }] });

      await expect(repo.updateUserActiveStatus(adminId, target.id, isActive)).resolves.toEqual({
        status: 'updated',
        user: {
          id: target.id,
          email: target.email,
          isActive,
        },
      });
      expect(transaction).toHaveBeenCalledTimes(1);
      expect(write).toHaveBeenNthCalledWith(1, expect.stringContaining('FOR UPDATE'), [
        adminId,
        target.id,
      ]);
      expect(write).toHaveBeenNthCalledWith(2, expect.stringContaining('WHERE id = $1'), [
        target.id,
        isActive,
      ]);
      expect(write).toHaveBeenNthCalledWith(3, expect.stringContaining('INSERT INTO audit_logs'), [
        adminId,
        action,
        target.id,
        JSON.stringify({ isActive }),
      ]);
    },
  );

  it('từ chối cập nhật trạng thái khi actor bị vô hiệu hóa/thiếu, target không tồn tại hoặc target là admin hoạt động cuối cùng', async () => {
    const { repo, write, query } = setup();
    const actorRow = { id: adminId, email: 'admin@example.test', role: 'ADMIN', is_active: true };
    const secondAdmin = {
      id: 'admin-2',
      email: 'admin2@example.test',
      role: 'ADMIN',
      is_active: true,
    };

    // Actor không hoạt động (ví dụ: admin đồng thời đã bị khóa trước dưới FOR UPDATE)
    write.mockResolvedValueOnce({
      rows: [{ ...actorRow, is_active: false }, secondAdmin],
    });
    await expect(repo.updateUserActiveStatus(adminId, 'admin-2', false)).resolves.toEqual({
      status: 'actor_forbidden',
    });

    // Thiếu target
    write.mockResolvedValueOnce({ rows: [actorRow] });
    await expect(repo.updateUserActiveStatus(adminId, 'missing', false)).resolves.toEqual({
      status: 'not_found',
    });

    // Vô hiệu hóa admin hoạt động duy nhất còn lại
    write.mockResolvedValueOnce({ rows: [{ ...actorRow, role: 'ADMIN', is_active: true }] });
    // Lưu ý: actor đang hoạt động, target cũng là ADMIN đang hoạt động và không còn ADMIN hoạt động nào khác
    write.mockReset();
    write
      .mockResolvedValueOnce({
        rows: [
          {
            id: 'non-admin-caller',
            email: 'caregiver@example.test',
            role: 'CAREGIVER',
            is_active: true,
          },
        ],
      })
      .mockResolvedValueOnce({
        rows: [{ ...actorRow, is_active: false }, secondAdmin],
      })
      .mockResolvedValueOnce({
        rows: [
          { id: 'other-admin', email: 'other@example.test', role: 'ADMIN', is_active: false },
          { ...actorRow, is_active: true },
        ],
      });
    await expect(
      repo.updateUserActiveStatus('non-admin-caller', secondAdmin.id, false),
    ).resolves.toEqual({ status: 'actor_forbidden' });
    await expect(repo.updateUserActiveStatus(adminId, secondAdmin.id, false)).resolves.toEqual({
      status: 'actor_forbidden',
    });
    await expect(repo.updateUserActiveStatus('other-admin', adminId, false)).resolves.toEqual({
      status: 'actor_forbidden',
    });

    // Actor đang hoạt động cố khóa admin hoạt động duy nhất (khi target là admin hoạt động duy nhất)
    write.mockResolvedValueOnce({
      rows: [
        { id: adminId, email: 'a1@example.test', role: 'ADMIN', is_active: true },
        { id: 'target-admin', email: 'a2@example.test', role: 'ADMIN', is_active: true },
      ],
    });
    // Thực tế khi cả hai đều đang hoạt động, khóa một người sẽ thành công vì người còn lại vẫn hoạt động;
    // trường hợp actor là ADMIN đang hoạt động và target là ADMIN hoạt động duy nhất khác chỉ xảy ra nếu actor != ADMIN,
    // HOẶC nếu actor tự khóa chính mình (đã bị chặn ở service, và nếu lọt xuống repo thì hasOtherActiveAdmin=false -> last_admin).
    write.mockReset();
    write.mockResolvedValueOnce({ rows: [actorRow] });
    await expect(repo.updateUserActiveStatus(adminId, adminId, false)).resolves.toEqual({
      status: 'last_admin',
    });

    // Thiếu target khi actor đang hoạt động
    write.mockResolvedValueOnce({ rows: [actorRow] });
    await expect(repo.updateUserActiveStatus(adminId, 'missing', false)).resolves.toEqual({
      status: 'not_found',
    });

    // Khóa secondAdmin thành công khi actorRow vẫn hoạt động, và kích hoạt lại một admin thành công
    write
      .mockResolvedValueOnce({ rows: [actorRow, secondAdmin] })
      .mockResolvedValueOnce({ rows: [{ ...secondAdmin, is_active: false }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [actorRow, { ...secondAdmin, is_active: false }] })
      .mockResolvedValueOnce({ rows: [secondAdmin] })
      .mockResolvedValueOnce({ rows: [] });
    await expect(repo.updateUserActiveStatus(adminId, secondAdmin.id, false)).resolves.toEqual({
      status: 'updated',
      user: { id: secondAdmin.id, email: secondAdmin.email, isActive: false },
    });
    await expect(repo.updateUserActiveStatus(adminId, secondAdmin.id, true)).resolves.toEqual({
      status: 'updated',
      user: { id: secondAdmin.id, email: secondAdmin.email, isActive: true },
    });

    // Target của quota household không tồn tại vẫn trả về null mà không cần đọc thêm
    write.mockResolvedValueOnce({ rows: [] });
    await expect(repo.updateHouseholdQuota(adminId, 'missing', {})).resolves.toBeNull();
    expect(query).not.toHaveBeenCalled();
  });

  it.each([
    { input: {}, insert: [12, 150, 14, 'STANDARD'], update: [null, null, null, null] },
    {
      input: {
        maxCameras: 20,
        storageQuotaGb: 220,
        retentionDays: 21,
        servicePlan: 'PREMIUM' as const,
      },
      insert: [20, 220, 21, 'PREMIUM'],
      update: [20, 220, 21, 'PREMIUM'],
    },
  ])(
    'điền giá trị mặc định cho household mới và giữ nguyên các giá trị bỏ trống khi xung đột (%j)',
    async ({ input, insert, update }) => {
      const { repo, query, write } = setup();
      const [maxCameras, storageQuotaGb, retentionDays, servicePlan] = insert;
      write
        .mockResolvedValueOnce({ rows: [{ id: ownerId }] })
        .mockResolvedValueOnce({ rows: [settingsRow] })
        .mockResolvedValueOnce({
          rows: [
            {
              owner_user_id: ownerId,
              max_cameras: maxCameras,
              storage_quota_gb: storageQuotaGb,
              retention_days: retentionDays,
              service_plan: servicePlan,
            },
          ],
        });
      const quota = { maxCameras, storageQuotaGb, retentionDays, servicePlan };

      await expect(repo.updateHouseholdQuota(adminId, ownerId, input)).resolves.toEqual({
        ownerId,
        ...quota,
      });
      expect(query).not.toHaveBeenCalled();
      expect(write).toHaveBeenNthCalledWith(
        3,
        expect.stringContaining('COALESCE($6, household_settings.max_cameras)'),
        [ownerId, ...insert, ...update],
      );
      expect(write).toHaveBeenNthCalledWith(
        4,
        expect.stringContaining("'HOUSEHOLD_QUOTA_UPDATED'"),
        [adminId, ownerId, JSON.stringify(quota)],
      );
    },
  );

  it('ánh xạ diagnostics có phân trang không kèm media URL và xử lý các bộ đếm rỗng', async () => {
    const { repo, query } = setup();
    query
      .mockResolvedValueOnce({ rows: [{ pending: 1, synced: 7, failed: 2 }] })
      .mockResolvedValueOnce({
        rows: [{ channel: 'TELEGRAM', sent_24h: 8, failed_24h: 3, pending_24h: 2 }],
      })
      .mockResolvedValueOnce({ rows: [{ total: 18 }] })
      .mockResolvedValueOnce({
        rows: [
          {
            id: 'incident',
            subsystem: 'AI',
            code: 'AI_PROCESSING_FAILED',
            summary: 'AI failed',
            occurred_at: createdAt,
            media_url: 'https://example.test/private',
          },
        ],
      });

    await expect(repo.getServiceDiagnostics(3, 4)).resolves.toEqual({
      frigateSync: { pending: 1, synced: 7, failed: 2 },
      notificationChannels: [{ channel: 'TELEGRAM', sent24h: 8, failed24h: 3, pending24h: 2 }],
      incidents: {
        page: 3,
        pageSize: 4,
        total: 18,
        items: [
          {
            id: 'incident',
            subsystem: 'AI',
            code: 'AI_PROCESSING_FAILED',
            summary: 'AI failed',
            occurredAt: createdAt.toISOString(),
          },
        ],
      },
    });
    expect(query).toHaveBeenNthCalledWith(4, expect.stringContaining('LIMIT $1 OFFSET $2'), [4, 8]);
    await expect(repo.getServiceDiagnostics()).resolves.toEqual({
      frigateSync: { pending: 0, synced: 0, failed: 0 },
      notificationChannels: [],
      incidents: { page: 1, pageSize: 5, total: 0, items: [] },
    });
  });

  it('trả về cài đặt hệ thống hoặc giá trị mặc định đã định nghĩa cho cơ sở dữ liệu chưa khởi tạo', async () => {
    const { repo, query } = setup();
    query.mockResolvedValueOnce({ rows: [settingsRow] });
    await expect(repo.getSystemSettings()).resolves.toEqual({
      defaultMaxCameras: 12,
      defaultStorageQuotaGb: 150,
      allowedRetentionDays: [7, 14, 30],
      defaultRetentionDays: 14,
      sessionTimeoutMinutes: 45,
      requireMfaForAdmin: true,
      allowSelfSignup: false,
      maxLoginAttempts: 4,
      aiConfidenceFloor: 0.71,
      maxUploadMb: 20,
      updatedAt: createdAt.toISOString(),
    });
    await expect(repo.getSystemSettings()).resolves.toEqual({
      defaultMaxCameras: 8,
      defaultStorageQuotaGb: 100,
      allowedRetentionDays: [7, 14, 30, 60, 90],
      defaultRetentionDays: 30,
      sessionTimeoutMinutes: 60,
      requireMfaForAdmin: false,
      allowSelfSignup: false,
      maxLoginAttempts: 5,
      aiConfidenceFloor: 0.5,
      maxUploadMb: 10,
      updatedAt: expect.any(String),
    });
  });

  it.each([
    { dto: {}, params: [null, null, null, null] },
    {
      dto: {
        defaultMaxCameras: 3,
        defaultStorageQuotaGb: 90,
        defaultRetentionDays: 14,
        allowedRetentionDays: [7, 14],
      },
      params: [3, 90, 14, [7, 14]],
    },
  ])(
    'chỉ ghi các giới hạn tài nguyên được truyền vào và lưu lại thay đổi (%j)',
    async ({ dto, params }) => {
      const { repo, write, query, transaction } = setup();
      write
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [settingsRow] });
      const result = await repo.updateResourceLimits(adminId, dto);
      expect(result.defaultMaxCameras).toBe(12);
      expect(query).not.toHaveBeenCalled();
      expect(transaction).toHaveBeenCalledTimes(1);
      expect(write).toHaveBeenNthCalledWith(
        1,
        expect.stringContaining('COALESCE($4, allowed_retention_days)'),
        [...params, adminId],
      );
      expect(write).toHaveBeenNthCalledWith(
        2,
        expect.stringContaining("'RESOURCE_LIMITS_UPDATED'"),
        [adminId, JSON.stringify(dto)],
      );
      expect(write).toHaveBeenNthCalledWith(
        3,
        expect.stringContaining('FROM system_settings WHERE id = 1'),
      );
    },
  );

  it.each([
    { dto: {}, params: [null, null, null, null, null, null] },
    {
      dto: {
        sessionTimeoutMinutes: 30,
        requireMfaForAdmin: false,
        allowSelfSignup: false,
        maxLoginAttempts: 3,
        aiConfidenceFloor: 0.8,
        maxUploadMb: 50,
      },
      params: [30, false, false, 3, 0.8, 50],
    },
  ])(
    'giữ nguyên giá trị false tường minh và không làm thay đổi các trường không được chỉ định (%j)',
    async ({ dto, params }) => {
      const { repo, write, query, transaction } = setup();
      write
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [settingsRow] });
      const result = await repo.updateSystemSettings(adminId, dto);
      expect(result.sessionTimeoutMinutes).toBe(45);
      expect(query).not.toHaveBeenCalled();
      expect(transaction).toHaveBeenCalledTimes(1);
      expect(write).toHaveBeenNthCalledWith(
        1,
        expect.stringContaining('COALESCE($2, require_mfa_for_admin)'),
        [...params, adminId],
      );
      expect(write).toHaveBeenNthCalledWith(
        2,
        expect.stringContaining("'SYSTEM_SETTINGS_UPDATED'"),
        [adminId, JSON.stringify(dto)],
      );
      expect(write).toHaveBeenNthCalledWith(
        3,
        expect.stringContaining('FROM system_settings WHERE id = 1'),
      );
    },
  );

  it('gắn bộ lọc audit và phân trang cho cả hai truy vấn, ánh xạ metadata null thành object rỗng', async () => {
    const { repo, query } = setup();
    const entry = {
      id: 'audit-1',
      actor_user_id: adminId,
      actor_email: 'admin@example.test',
      actor_full_name: 'Admin',
      actor_role: 'ADMIN',
      action: 'USER_SUSPENDED',
      entity_type: 'user',
      entity_id: 'viewer',
      ip_address: '192.0.2.1',
      metadata: { isActive: false },
      created_at: createdAt,
    };
    query
      .mockResolvedValueOnce({ rows: [{ total: 10 }] })
      .mockResolvedValueOnce({ rows: [entry, { ...entry, id: 'audit-2', metadata: null }] });
    const filter = {
      page: 2,
      pageSize: 3,
      action: 'USER_SUSPENDED',
      entityType: 'user',
      search: "O'Brian",
    };
    const result = await repo.listAuditLogs(filter);
    expect(result).toMatchObject({
      page: 2,
      pageSize: 3,
      total: 10,
      items: [
        {
          id: 'audit-1',
          actorUserId: adminId,
          entityId: 'viewer',
          metadata: { isActive: false },
          createdAt: createdAt.toISOString(),
        },
        { id: 'audit-2', metadata: {} },
      ],
    });
    const params = ['USER_SUSPENDED', 'user', "%O'Brian%"];
    expect(query).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining('WHERE al.action = $1 AND al.entity_type = $2'),
      params,
    );
    expect(query).toHaveBeenNthCalledWith(2, expect.stringContaining('LIMIT $4 OFFSET $5'), [
      ...params,
      3,
      3,
    ]);
    expect(query.mock.calls.every(([sql]) => !sql.includes(filter.search))).toBe(true);

    await expect(repo.listAuditLogs({ page: 1, pageSize: 5 })).resolves.toEqual({
      page: 1,
      pageSize: 5,
      total: 0,
      items: [],
    });
    expect(query).toHaveBeenLastCalledWith(expect.stringContaining('LIMIT $1 OFFSET $2'), [5, 0]);
  });

  it('chỉ trả về các trường tóm tắt của tài khoản quản trị', async () => {
    const { repo, query } = setup();
    query.mockResolvedValueOnce({
      rows: [
        {
          id: adminId,
          email: 'admin@example.test',
          full_name: 'Admin',
          is_active: true,
          created_at: createdAt,
          password_hash: 'omitted-hash',
        },
      ],
    });

    await expect(repo.listAdminAccounts()).resolves.toEqual([
      {
        id: adminId,
        email: 'admin@example.test',
        fullName: 'Admin',
        isActive: true,
        createdAt: createdAt.toISOString(),
      },
    ]);
    expect(query).toHaveBeenCalledWith(expect.stringContaining("WHERE role = 'ADMIN'"));
  });
});
